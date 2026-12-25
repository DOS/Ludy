// SPDX-License-Identifier: AGPL-3.0-only
// Vietnamese and English copy for Mobile Project Punch List, Site Photo Verification,
// Offline Field Snag & Photo Queue, Client Handover Sign-Off, and Click-Only Metered
// @{gm} Handover Readiness Advisor (Wave 43A Slice 1, issue #12882).
// Uses {gm} placeholder only (zero hardcoded coworker name), zero "Hỏi <coworker>" wording,
// zero em/en dashes, and 100% key + placeholder parity across locales.

const vi = {
  // Entry & Sheet Header
  'teamwork.punchHandover.trigger': 'Lỗi & Bàn giao',
  'teamwork.punchHandover.triggerA11y': 'Mở danh sách lỗi và bàn giao cho dự án {name}',
  'teamwork.punchHandover.title': 'Lỗi & Bàn giao',
  'teamwork.punchHandover.back': 'Quay lại dự án',
  'teamwork.punchHandover.refresh': 'Làm mới',
  'teamwork.punchHandover.loading': 'Đang tải danh sách lỗi và biên bản bàn giao...',
  'teamwork.punchHandover.loadingDetail': 'Đang tải chi tiết...',
  'teamwork.punchHandover.loadMore': 'Tải thêm hạng mục lỗi',
  'teamwork.punchHandover.loadingMore': 'Đang tải thêm...',
  'teamwork.punchHandover.tab.punch': 'Danh sách lỗi ({count})',
  'teamwork.punchHandover.tab.handovers': 'Biên bản bàn giao ({count})',
  'teamwork.punchHandover.viewerBanner':
    'Chế độ chỉ xem. Bạn có thể theo dõi danh sách lỗi và biên bản bàn giao nhưng không thể chỉnh sửa hoặc chạy {gm}.',
  'teamwork.punchHandover.memberBanner':
    'Chế độ thành viên công trường. Bạn có thể ghi nhận lỗi, tải ảnh hiện trường và xem đánh giá từ {gm}; quản lý dự án sẽ nghiệm thu, ký bàn giao và áp dụng đề xuất.',
  'teamwork.punchHandover.archivedBanner':
    'Dự án đã lưu trữ (chỉ đọc). Bạn vẫn xem được lịch sử lỗi và biên bản bàn giao nhưng không thể chỉnh sửa.',
  'teamwork.punchHandover.offlineBanner':
    'Đang ngoại tuyến hoặc ở chế độ chỉ đọc. Bạn vẫn có thể lưu lỗi mới và ảnh hiện trường vào hàng đợi ngoại tuyến trên máy để đồng bộ tự động khi có mạng.',
  'teamwork.punchHandover.offlineBannerReadOnly':
    'Đang ngoại tuyến hoặc ở chế độ chỉ đọc. Dữ liệu máy chủ sẽ được tải lại khi có kết nối mạng.',
  'teamwork.punchHandover.offlineWriteBlocked':
    'Cần kết nối mạng trực tiếp tới máy chủ để thực hiện thao tác này hoặc chạy {gm}.',
  'teamwork.punchHandover.retryConnection': 'Thử kết nối lại',

  // Summary KPIs & Readiness Overview
  'teamwork.punchHandover.kpi.heading': 'Tổng quan nghiệm thu & bàn giao',
  'teamwork.punchHandover.kpi.readinessReady': 'Sẵn sàng bàn giao',
  'teamwork.punchHandover.kpi.readinessBlocked': 'Còn lỗi nghiêm trọng chặn bàn giao',
  'teamwork.punchHandover.kpi.readinessCaution': 'Còn hạng mục cần hoàn tất trước bàn giao',
  'teamwork.punchHandover.kpi.statusCounts':
    '{total} hạng mục ({open} mở · {inProgress} đang xử lý · {ready} chờ nghiệm thu · {verified} đã nghiệm thu · {waived} miễn trừ)',
  'teamwork.punchHandover.kpi.openCritical': 'Lỗi nghiêm trọng mở: {count}',
  'teamwork.punchHandover.kpi.overdue': 'Quá hạn: {count}',
  'teamwork.punchHandover.kpi.photos': 'Ảnh hiện trường: {count}',

  // Filters & Statuses (Punch Items)
  'teamwork.punchHandover.filter.all': 'Tất cả',
  'teamwork.punchHandover.punchStatus.open': 'Mở',
  'teamwork.punchHandover.punchStatus.in_progress': 'Đang xử lý',
  'teamwork.punchHandover.punchStatus.ready_for_verify': 'Chờ nghiệm thu',
  'teamwork.punchHandover.punchStatus.verified': 'Đã nghiệm thu',
  'teamwork.punchHandover.punchStatus.waived': 'Miễn trừ',
  'teamwork.punchHandover.severity.critical': 'Nghiêm trọng',
  'teamwork.punchHandover.severity.major': 'Quan trọng',
  'teamwork.punchHandover.severity.minor': 'Nhỏ',
  'teamwork.punchHandover.searchPlaceholder': 'Tìm mã lỗi, tiêu đề, vị trí...',
  'teamwork.punchHandover.searchA11y': 'Tìm kiếm hạng mục lỗi trong dự án',
  'teamwork.punchHandover.searchClear': 'Xóa tìm',

  // Punch List & Detail
  'teamwork.punchHandover.punch.listHeading': 'Danh sách hạng mục lỗi ({count})',
  'teamwork.punchHandover.punch.emptyTitle': 'Chưa có hạng mục lỗi nào',
  'teamwork.punchHandover.punch.emptyBody':
    'Ghi nhận lỗi hiện trường kèm vị trí, mức độ và ảnh trước/sau/nghiệm thu để kiểm soát chất lượng trước bàn giao.',
  'teamwork.punchHandover.punch.emptyFilter': 'Không có hạng mục lỗi nào khớp bộ lọc hiện tại.',
  'teamwork.punchHandover.punch.locationMeta': 'Vị trí: {location}',
  'teamwork.punchHandover.punch.dueMeta': 'Hạn: {date}',
  'teamwork.punchHandover.punch.assigneeMeta': 'Phụ trách: {name}',
  'teamwork.punchHandover.punch.subcontractMeta': 'Thầu phụ: [{code}] {title}',
  'teamwork.punchHandover.punch.photosMeta': '{count} ảnh',
  'teamwork.punchHandover.punch.taintedBadge': 'Đề xuất AI',
  'teamwork.punchHandover.punch.lockedBadge': 'Đã khóa',
  'teamwork.punchHandover.punch.selectA11y': 'Mở chi tiết hạng mục lỗi {code} {title}',
  'teamwork.punchHandover.punch.detailHeading': 'Chi tiết hạng mục lỗi',
  'teamwork.punchHandover.punch.backToList': 'Danh sách lỗi',
  'teamwork.punchHandover.punch.descriptionLabel': 'Mô tả chi tiết',
  'teamwork.punchHandover.punch.resolutionNoteLabel': 'Ghi chú xử lý / nghiệm thu',
  'teamwork.punchHandover.punch.verifiedBy': 'Nghiệm thu bởi {name} lúc {time}',
  'teamwork.punchHandover.punch.lockedHint':
    'Hạng mục đã nghiệm thu hoặc miễn trừ nên bị khóa chỉnh sửa. Quản lý có thể mở lại nếu cần khắc phục thêm.',
  'teamwork.punchHandover.punch.transitionsHeading': 'Chuyển trạng thái',

  // Punch Actions & Forms
  'teamwork.punchHandover.action.newPunch': 'Ghi lỗi mới',
  'teamwork.punchHandover.action.editPunch': 'Sửa lỗi',
  'teamwork.punchHandover.action.deletePunch': 'Xóa lỗi',
  'teamwork.punchHandover.action.reloadLatest': 'Tải bản mới nhất',
  'teamwork.punchHandover.action.cancel': 'Hủy',
  'teamwork.punchHandover.action.save': 'Lưu thay đổi',
  'teamwork.punchHandover.action.createOnline': 'Lưu lên máy chủ',
  'teamwork.punchHandover.action.saveOffline': 'Lưu vào hàng đợi ngoại tuyến',
  'teamwork.punchHandover.punch.form.createTitle': 'Ghi hạng mục lỗi hiện trường',
  'teamwork.punchHandover.punch.form.editTitle': 'Sửa hạng mục lỗi',
  'teamwork.punchHandover.punch.form.editQueuedTitle': 'Sửa lỗi trong hàng đợi ngoại tuyến',
  'teamwork.punchHandover.punch.form.codeLabel': 'Mã lỗi (tùy chọn, tự sinh nếu để trống)',
  'teamwork.punchHandover.punch.form.codePlaceholder': 'Ví dụ: PL-001',
  'teamwork.punchHandover.punch.form.titleLabel': 'Tiêu đề lỗi (bắt buộc)',
  'teamwork.punchHandover.punch.form.titlePlaceholder': 'Ví dụ: Rò nước khớp nối ống đứng WC tầng 3',
  'teamwork.punchHandover.punch.form.severityLabel': 'Mức độ nghiêm trọng',
  'teamwork.punchHandover.punch.form.criticalDowngradeHint':
    'Chỉ quản lý dự án mới được hạ mức lỗi nghiêm trọng.',
  'teamwork.punchHandover.punch.form.locationLabel': 'Vị trí / khu vực (tùy chọn)',
  'teamwork.punchHandover.punch.form.locationPlaceholder': 'Ví dụ: Tầng 3 · WC khu B · Trục C4',
  'teamwork.punchHandover.punch.form.dueDateLabel': 'Hạn khắc phục (YYYY-MM-DD, tùy chọn)',
  'teamwork.punchHandover.punch.form.assigneeLabel': 'Người phụ trách (tùy chọn)',
  'teamwork.punchHandover.punch.form.noAssignee': 'Chưa giao người phụ trách',
  'teamwork.punchHandover.punch.form.subcontractLabel': 'Hợp đồng thầu phụ (tùy chọn)',
  'teamwork.punchHandover.punch.form.noSubcontract': 'Không gắn thầu phụ',
  'teamwork.punchHandover.punch.form.taskLabel': 'Công việc liên kết (tùy chọn)',
  'teamwork.punchHandover.punch.form.noTask': 'Không gắn công việc',
  'teamwork.punchHandover.punch.form.descriptionLabel': 'Mô tả chi tiết (tùy chọn)',
  'teamwork.punchHandover.punch.form.descriptionPlaceholder': 'Mô tả hiện trạng, yêu cầu kỹ thuật cần khắc phục...',
  'teamwork.punchHandover.punch.form.resolutionNoteLabel': 'Ghi chú xử lý / nghiệm thu (tùy chọn)',
  'teamwork.punchHandover.punch.form.resolutionNotePlaceholder': 'Ghi nhận cách xử lý hoặc căn cứ miễn trừ...',
  'teamwork.punchHandover.punch.form.draftPhotosHeading': 'Ảnh đính kèm cùng lỗi ({count})',
  'teamwork.punchHandover.punch.form.draftPhotosHint':
    'Ảnh sẽ tự động tải lên ngay sau khi lỗi được đồng bộ lên máy chủ.',
  'teamwork.punchHandover.punch.form.removeDraftPhoto': 'Gỡ ảnh',
  'teamwork.punchHandover.punch.transition.title': 'Chuyển trạng thái [{code}] -> {status}',
  'teamwork.punchHandover.punch.transition.noteLabel': 'Ghi chú xử lý / nghiệm thu (tùy chọn)',
  'teamwork.punchHandover.punch.transition.notePlaceholder':
    'Nhập kết quả kiểm tra hiện trường hoặc lý do miễn trừ...',
  'teamwork.punchHandover.punch.transition.confirmBtn': 'Xác nhận chuyển trạng thái',
  'teamwork.punchHandover.punch.delete.title': 'Xóa hạng mục lỗi?',
  'teamwork.punchHandover.punch.delete.body':
    'Xóa hạng mục lỗi "{title}" và toàn bộ ảnh đính kèm? Hạng mục đã nghiệm thu không thể xóa.',
  'teamwork.punchHandover.punch.delete.confirm': 'Xác nhận xóa',

  // Site Verification Photos
  'teamwork.punchHandover.photos.heading': 'Ảnh kiểm chứng hiện trường ({count}/{max})',
  'teamwork.punchHandover.photos.empty': 'Chưa có ảnh kiểm chứng nào cho hạng mục lỗi này.',
  'teamwork.punchHandover.photos.kind.before': 'Trước xử lý',
  'teamwork.punchHandover.photos.kind.after': 'Sau xử lý',
  'teamwork.punchHandover.photos.kind.verification': 'Nghiệm thu',
  'teamwork.punchHandover.photos.kindLabel': 'Loại ảnh',
  'teamwork.punchHandover.photos.captionLabel': 'Chú thích ảnh (tùy chọn)',
  'teamwork.punchHandover.photos.captionPlaceholder': 'Ví dụ: Đã xử lý chống thấm và thử nước 24h',
  'teamwork.punchHandover.photos.cameraBtn': 'Chụp ảnh',
  'teamwork.punchHandover.photos.libraryBtn': 'Chọn từ thư viện',
  'teamwork.punchHandover.photos.uploading': 'Đang xử lý ảnh...',
  'teamwork.punchHandover.photos.loadingPreview': 'Đang tải ảnh...',
  'teamwork.punchHandover.photos.previewFailed': 'Không tải được ảnh xem trước.',
  'teamwork.punchHandover.photos.retryPreview': 'Tải lại ảnh',
  'teamwork.punchHandover.photos.openFullscreenA11y': 'Xem toàn màn hình ảnh {name}',
  'teamwork.punchHandover.photos.closeFullscreen': 'Đóng ảnh',
  'teamwork.punchHandover.photos.deleteBtn': 'Xóa ảnh',
  'teamwork.punchHandover.photos.deleteTitle': 'Xóa ảnh kiểm chứng?',
  'teamwork.punchHandover.photos.deleteBody': 'Xóa ảnh "{name}" khỏi hạng mục lỗi này?',
  'teamwork.punchHandover.photos.deleteConfirm': 'Xóa ảnh',
  'teamwork.punchHandover.photos.uploaded': 'Đã tải ảnh kiểm chứng lên máy chủ.',
  'teamwork.punchHandover.photos.queued': 'Đã đưa ảnh vào hàng đợi ngoại tuyến để tải khi có mạng.',
  'teamwork.punchHandover.photos.partialQueueFailed':
    'Đã tạo lỗi [{code}], nhưng không thể xếp hàng {failed} ảnh đính kèm. Mở chi tiết để tải lại ảnh.',
  'teamwork.punchHandover.photos.deleted': 'Đã xóa ảnh kiểm chứng.',
  'teamwork.punchHandover.photos.permissionDenied':
    'Chưa có quyền truy cập máy ảnh hoặc thư viện ảnh. Hãy bật quyền trong Cài đặt điện thoại.',
  'teamwork.punchHandover.photos.mediaUnavailable':
    'Thiết bị chưa hỗ trợ máy ảnh hoặc thư viện ảnh trong bản dựng này.',
  'teamwork.punchHandover.photos.limitReached':
    'Hạng mục lỗi đã đạt giới hạn tối đa {max} ảnh.',
  'teamwork.punchHandover.photos.errorEmpty': 'Tệp ảnh trống, vui lòng chọn lại ảnh hợp lệ.',
  'teamwork.punchHandover.photos.errorTooLarge': 'Ảnh vượt quá giới hạn 10 MB của máy chủ.',
  'teamwork.punchHandover.photos.errorUnsupported': 'Chỉ hỗ trợ ảnh JPEG, PNG hoặc WebP.',
  'teamwork.punchHandover.photos.errorInvalidSource': 'Không đọc được tệp ảnh trên thiết bị.',

  // Offline Field Snag & Photo Queue
  'teamwork.punchHandover.queue.heading': 'Hàng đợi hiện trường ngoại tuyến ({count})',
  'teamwork.punchHandover.queue.badge': '{count} chờ đồng bộ',
  'teamwork.punchHandover.queue.subtitle':
    'Lỗi và ảnh lưu an toàn trên thiết bị kèm khóa chống trùng cố định. Bấm đồng bộ khi có mạng để gửi không tạo bản trùng.',
  'teamwork.punchHandover.queue.syncNow': 'Đồng bộ ngay ({count})',
  'teamwork.punchHandover.queue.syncing': 'Đang đồng bộ...',
  'teamwork.punchHandover.queue.status.pending': 'Chờ đồng bộ',
  'teamwork.punchHandover.queue.status.syncing': 'Đang gửi',
  'teamwork.punchHandover.queue.status.failed': 'Cần kiểm tra',
  'teamwork.punchHandover.queue.editBtn': 'Sửa bản nháp',
  'teamwork.punchHandover.queue.discardBtn': 'Hủy bản lưu',
  'teamwork.punchHandover.queue.discardTitle': 'Xóa mục khỏi hàng đợi ngoại tuyến?',
  'teamwork.punchHandover.queue.discardBody':
    'Xóa mục "{name}" chưa đồng bộ khỏi thiết bị này? Thao tác này không thể hoàn tác.',
  'teamwork.punchHandover.queue.discardConfirm': 'Xóa khỏi hàng đợi',
  'teamwork.punchHandover.queue.photoItemTitle': 'Ảnh [{kind}] {name}',
  'teamwork.punchHandover.queue.outcomeUnknownHint':
    'Lần gửi trước bị mất mạng chưa rõ kết quả máy chủ. Hãy bấm Đồng bộ trước để tránh tạo trùng.',
  'teamwork.punchHandover.queue.idempotencyExpiredHint':
    'Khóa chống trùng trên máy chủ chỉ lưu 7 ngày và bản lưu này đã quá hạn an toàn 6 ngày. Hãy kiểm tra danh sách trên máy chủ rồi xóa bản lưu hoặc tạo lại thủ công.',
  'teamwork.punchHandover.queue.savedOffline':
    'Đã lưu lỗi vào hàng đợi ngoại tuyến. Hệ thống sẽ đồng bộ khi có mạng mà không tạo trùng.',
  'teamwork.punchHandover.queue.networkFallbackSaved':
    'Mất kết nối khi gửi máy chủ. Đã lưu lỗi vào hàng đợi ngoại tuyến với cùng khóa chống trùng.',
  'teamwork.punchHandover.queue.draftUpdated': 'Đã cập nhật bản nháp lỗi trong hàng đợi ngoại tuyến.',
  'teamwork.punchHandover.queue.draftAlreadySyncing':
    'Bản nháp đang đồng bộ hoặc đã gửi lên máy chủ. Hãy đóng cửa sổ và kiểm tra danh sách.',
  'teamwork.punchHandover.queue.draftDiscarded': 'Đã xóa mục khỏi hàng đợi ngoại tuyến.',
  'teamwork.punchHandover.queue.syncDone': 'Đã đồng bộ {synced} mục (lỗi và ảnh) lên máy chủ.',
  'teamwork.punchHandover.queue.syncPartial':
    'Đã đồng bộ {synced} mục, còn {remaining} mục chờ thử lại hoặc cần kiểm tra.',
  'teamwork.punchHandover.queue.syncStillOffline':
    'Vẫn chưa kết nối được máy chủ. Dữ liệu được giữ nguyên trong hàng đợi ngoại tuyến.',
  'teamwork.punchHandover.queue.queueFull':
    'Hàng đợi ngoại tuyến đã đầy (tối đa {max} mục). Hãy đồng bộ hoặc xóa bớt trước khi thêm mới.',
  'teamwork.punchHandover.queue.tooLarge':
    'Dữ liệu hàng đợi vượt giới hạn lưu trữ an toàn trên thiết bị. Hãy rút gọn mô tả hoặc đồng bộ bớt mục.',
  'teamwork.punchHandover.queue.disconnectWarning':
    'Đang có {count} hạng mục lỗi hoặc ảnh nghiệm thu chưa đồng bộ trong hàng đợi ngoại tuyến. Ngắt kết nối sẽ xóa vĩnh viễn các mục này khỏi thiết bị.',
  'teamwork.punchHandover.queue.attemptsMeta': 'Đã thử {attempts} lần',

  // Client Handovers Tab
  'teamwork.punchHandover.handoverStatus.draft': 'Nháp',
  'teamwork.punchHandover.handoverStatus.ready': 'Sẵn sàng ký',
  'teamwork.punchHandover.handoverStatus.signed': 'Đã ký bàn giao',
  'teamwork.punchHandover.handoverStatus.voided': 'Đã hủy',
  'teamwork.punchHandover.handover.listHeading': 'Biên bản bàn giao khách hàng ({count})',
  'teamwork.punchHandover.handover.emptyTitle': 'Chưa có biên bản bàn giao nào',
  'teamwork.punchHandover.handover.emptyBody':
    'Tạo biên bản bàn giao khi công trình gần hoàn tất, kiểm soát lỗi nghiêm trọng và ghi nhận xác nhận ký từ khách hàng.',
  'teamwork.punchHandover.handover.emptyFilter': 'Không có biên bản nào khớp bộ lọc hiện tại.',
  'teamwork.punchHandover.handover.dateMeta': 'Ngày bàn giao: {date}',
  'teamwork.punchHandover.handover.clientMeta': 'Khách hàng: {name}',
  'teamwork.punchHandover.handover.contactMeta': 'Liên hệ: {contact}',
  'teamwork.punchHandover.handover.signedByMeta': 'Người ký phía khách: {name}',
  'teamwork.punchHandover.handover.signedAtMeta': 'Ký lúc: {time}',
  'teamwork.punchHandover.handover.portalVisibleBadge': 'Hiện trên Cổng KH',
  'teamwork.punchHandover.handover.portalHiddenBadge': 'Nội bộ',
  'teamwork.punchHandover.handover.openCriticalAckBadge': 'Đã xác nhận còn lỗi nghiêm trọng',
  'teamwork.punchHandover.handover.signedImmutableHint':
    'Biên bản đã ký bàn giao được khóa cố định để bảo toàn hồ sơ nghiệm thu và không thể sửa, hủy hoặc xóa.',
  'teamwork.punchHandover.handover.selectA11y': 'Mở chi tiết biên bản bàn giao {number} {title}',
  'teamwork.punchHandover.handover.detailHeading': 'Chi tiết biên bản bàn giao',
  'teamwork.punchHandover.handover.backToList': 'Danh sách bàn giao',
  'teamwork.punchHandover.handover.scopeLabel': 'Phạm vi bàn giao',
  'teamwork.punchHandover.handover.action.new': 'Tạo biên bản bàn giao',
  'teamwork.punchHandover.handover.action.edit': 'Sửa biên bản',
  'teamwork.punchHandover.handover.action.markReady': 'Đánh dấu sẵn sàng ký',
  'teamwork.punchHandover.handover.action.sign': 'Ghi nhận ký bàn giao',
  'teamwork.punchHandover.handover.action.void': 'Hủy biên bản',
  'teamwork.punchHandover.handover.action.delete': 'Xóa bản nháp',
  'teamwork.punchHandover.handover.action.togglePortalOn': 'Hiển thị trên Cổng KH',
  'teamwork.punchHandover.handover.action.togglePortalOff': 'Ẩn khỏi Cổng KH',
  'teamwork.punchHandover.handover.form.createTitle': 'Tạo biên bản bàn giao khách hàng',
  'teamwork.punchHandover.handover.form.editTitle': 'Sửa biên bản bàn giao',
  'teamwork.punchHandover.handover.form.numberLabel': 'Số biên bản (tùy chọn, tự sinh nếu để trống)',
  'teamwork.punchHandover.handover.form.numberPlaceholder': 'Ví dụ: BBG-2026-001',
  'teamwork.punchHandover.handover.form.titleLabel': 'Tiêu đề biên bản (bắt buộc)',
  'teamwork.punchHandover.handover.form.titlePlaceholder': 'Ví dụ: Biên bản nghiệm thu bàn giao giai đoạn 1',
  'teamwork.punchHandover.handover.form.dateLabel': 'Ngày bàn giao (YYYY-MM-DD, bắt buộc)',
  'teamwork.punchHandover.handover.form.clientNameLabel': 'Tên khách hàng / Chủ đầu tư',
  'teamwork.punchHandover.handover.form.clientNamePlaceholder': 'Ví dụ: Công ty TNHH Minh Khang',
  'teamwork.punchHandover.handover.form.clientContactLabel': 'Người đại diện / liên hệ phía khách',
  'teamwork.punchHandover.handover.form.clientContactPlaceholder': 'Ví dụ: Anh Tuấn - 0909...',
  'teamwork.punchHandover.handover.form.scopeLabel': 'Phạm vi bàn giao & ghi chú',
  'teamwork.punchHandover.handover.form.scopePlaceholder': 'Mô tả hạng mục bàn giao, hồ sơ đính kèm, điều kiện bảo hành...',
  'teamwork.punchHandover.handover.form.portalVisibleLabel':
    'Cho phép khách xem biên bản này trên Cổng Khách hàng (khi ở trạng thái Sẵn sàng / Đã ký)',
  'teamwork.punchHandover.handover.readyDialog.title': 'Chuyển biên bản sang Sẵn sàng ký?',
  'teamwork.punchHandover.handover.readyDialog.description':
    'Xác nhận biên bản "{title}" đã đủ thông tin để khách hàng xem xét và ký bàn giao.',
  'teamwork.punchHandover.handover.readyDialog.confirmBtn': 'Xác nhận sẵn sàng ký',
  'teamwork.punchHandover.handover.signDialog.title': 'Ghi nhận ký bàn giao khách hàng',
  'teamwork.punchHandover.handover.signDialog.humanNotice':
    'Xác nhận ký bàn giao do quản lý dự án trực tiếp thực hiện. Sau khi ký, biên bản sẽ bị khóa cố định không thể chỉnh sửa hay hủy.',
  'teamwork.punchHandover.handover.signDialog.signedByLabel': 'Họ tên người ký phía khách hàng (bắt buộc)',
  'teamwork.punchHandover.handover.signDialog.signedByPlaceholder': 'Ví dụ: Nguyễn Văn An - Đại diện CĐT',
  'teamwork.punchHandover.handover.signDialog.confirmBtn': 'Xác nhận ký bàn giao',
  'teamwork.punchHandover.handover.openCriticalWarning':
    'Cảnh báo: Dự án hiện vẫn còn {count} lỗi nghiêm trọng chưa đóng. Bạn phải xác nhận rõ ràng nếu vẫn muốn tiếp tục.',
  'teamwork.punchHandover.handover.openCriticalAckCheckbox':
    'Tôi đã biết dự án còn {count} lỗi nghiêm trọng đang mở và xác nhận vẫn tiếp tục.',
  'teamwork.punchHandover.handover.voidDialog.title': 'Hủy biên bản bàn giao?',
  'teamwork.punchHandover.handover.voidDialog.body':
    'Hủy biên bản "{title}"? Biên bản bị hủy sẽ tự ẩn khỏi Cổng Khách hàng.',
  'teamwork.punchHandover.handover.voidDialog.confirm': 'Xác nhận hủy',
  'teamwork.punchHandover.handover.deleteDialog.title': 'Xóa biên bản nháp?',
  'teamwork.punchHandover.handover.deleteDialog.body':
    'Xóa biên bản nháp "{title}"? Thao tác này không thể hoàn tác.',
  'teamwork.punchHandover.handover.deleteDialog.confirm': 'Xác nhận xóa',

  // Feedbacks & Errors
  'teamwork.punchHandover.feedback.punchCreated': 'Đã tạo hạng mục lỗi [{code}].',
  'teamwork.punchHandover.feedback.punchUpdated': 'Đã cập nhật hạng mục lỗi [{code}].',
  'teamwork.punchHandover.feedback.punchTransitioned':
    'Đã chuyển [{code}] sang trạng thái {status}.',
  'teamwork.punchHandover.feedback.punchDeleted': 'Đã xóa hạng mục lỗi.',
  'teamwork.punchHandover.feedback.handoverCreated': 'Đã tạo biên bản bàn giao [{number}].',
  'teamwork.punchHandover.feedback.handoverUpdated': 'Đã cập nhật biên bản bàn giao [{number}].',
  'teamwork.punchHandover.feedback.handoverReady': 'Đã chuyển biên bản [{number}] sang Sẵn sàng ký.',
  'teamwork.punchHandover.feedback.handoverSigned': 'Đã ghi nhận ký biên bản bàn giao [{number}].',
  'teamwork.punchHandover.feedback.handoverVoided': 'Đã hủy biên bản bàn giao [{number}].',
  'teamwork.punchHandover.feedback.handoverDeleted': 'Đã xóa biên bản bàn giao nháp.',
  'teamwork.punchHandover.feedback.portalUpdated': 'Đã cập nhật hiển thị Cổng Khách hàng.',
  'teamwork.punchHandover.error.generic': 'Chưa tải hoặc cập nhật được dữ liệu. Hãy thử lại.',
  'teamwork.punchHandover.error.stalePunch':
    'Hạng mục lỗi vừa được cập nhật ở nơi khác. Hãy bấm "Tải bản mới nhất" rồi kiểm tra lại.',
  'teamwork.punchHandover.error.staleHandover':
    'Biên bản bàn giao vừa được cập nhật ở nơi khác. Hãy bấm "Tải bản mới nhất" rồi kiểm tra lại.',
  'teamwork.punchHandover.error.punchLocked':
    'Hạng mục lỗi đã nghiệm thu hoặc miễn trừ nên không thể sửa hay xóa.',
  'teamwork.punchHandover.error.handoverSignedImmutable':
    'Biên bản đã ký bàn giao không thể chỉnh sửa, hủy hoặc xóa.',
  'teamwork.punchHandover.error.handoverLocked':
    'Biên bản bàn giao đang ở trạng thái khóa nên không thể chỉnh sửa hoặc xóa.',
  'teamwork.punchHandover.error.openCriticalRequired':
    'Vui lòng tích xác nhận dự án còn lỗi nghiêm trọng đang mở trước khi tiếp tục.',
  'teamwork.punchHandover.error.codeExists': 'Mã lỗi này đã tồn tại trong dự án.',
  'teamwork.punchHandover.error.handoverNumberExists': 'Số biên bản này đã tồn tại trong dự án.',
  'teamwork.punchHandover.error.titleRequired': 'Vui lòng nhập tiêu đề.',
  'teamwork.punchHandover.error.codeInvalid':
    'Mã chỉ được gồm chữ, số, dấu chấm, gạch dưới hoặc gạch ngang và bắt đầu bằng chữ hoặc số.',
  'teamwork.punchHandover.error.dateInvalid': 'Ngày phải theo định dạng YYYY-MM-DD hợp lệ.',
  'teamwork.punchHandover.error.signedByRequired': 'Vui lòng nhập họ tên người ký phía khách hàng.',
  'teamwork.punchHandover.error.restricted': 'Bạn không có quyền thực hiện thao tác này.',

  // Click-Only @Vy Handover Readiness & Snag Triage Advisor
  'teamwork.punchHandover.vy.heading': 'Đánh giá sẵn sàng bàn giao cùng {gm}',
  'teamwork.punchHandover.vy.subtitle':
    'Chỉ chạy khi bạn bấm nút. Rà soát lỗi nghiêm trọng, ảnh nghiệm thu còn thiếu, lỗi quá hạn và biên bản bàn giao.',
  'teamwork.punchHandover.vy.scopeAll': 'Toàn dự án',
  'teamwork.punchHandover.vy.scopeSelectedPunch': 'Lỗi đang xem',
  'teamwork.punchHandover.vy.scopeSelectedHandover': 'Biên bản đang xem',
  'teamwork.punchHandover.vy.runBtn': 'Đánh giá sẵn sàng với {gm}',
  'teamwork.punchHandover.vy.refreshBtn': 'Chạy đánh giá lại với {gm}',
  'teamwork.punchHandover.vy.running': 'Đang rà soát lỗi và hồ sơ bàn giao...',
  'teamwork.punchHandover.vy.idleHint':
    'Chưa chạy đánh giá. Bấm nút phía trên để {gm} kiểm tra mức sẵn sàng bàn giao (không tự chạy khi mở màn hình hay đổi bộ lọc).',
  'teamwork.punchHandover.vy.badgeAi': 'AI ({gm})',
  'teamwork.punchHandover.vy.badgeDeterministic': 'Kiểm tra quy tắc (Deterministic)',
  'teamwork.punchHandover.vy.verdict.ready': 'Sẵn sàng bàn giao',
  'teamwork.punchHandover.vy.verdict.caution': 'Cần bổ sung',
  'teamwork.punchHandover.vy.verdict.blocked': 'Chưa thể bàn giao',
  'teamwork.punchHandover.vy.humanApprovalNotice':
    'Kết quả từ {gm} chỉ mang tính tham khảo và cần người duyệt. Áp dụng đề xuất chỉ tạo việc khắc phục hoặc lỗi nháp, tuyệt đối không tự ký/hủy biên bản hay tự nghiệm thu/xóa lỗi.',
  'teamwork.punchHandover.vy.aiState.off': 'AI đang tắt. Hiển thị kết quả kiểm tra bằng quy tắc.',
  'teamwork.punchHandover.vy.aiState.paused': 'AI đang tạm dừng. Hiển thị kết quả kiểm tra bằng quy tắc.',
  'teamwork.punchHandover.vy.aiState.budget': 'Đã hết ngân sách AI. Hiển thị kết quả kiểm tra bằng quy tắc.',
  'teamwork.punchHandover.vy.aiState.forbidden': 'Không có quyền dùng AI. Hiển thị kết quả kiểm tra bằng quy tắc.',
  'teamwork.punchHandover.vy.aiState.busy': 'Hệ thống AI đang bận. Hiển thị kết quả kiểm tra bằng quy tắc.',
  'teamwork.punchHandover.vy.aiState.refused': 'AI từ chối yêu cầu. Hiển thị kết quả kiểm tra bằng quy tắc.',
  'teamwork.punchHandover.vy.aiState.unavailable': 'AI tạm không khả dụng. Hiển thị kết quả kiểm tra bằng quy tắc.',
  'teamwork.punchHandover.vy.statsLine':
    '{total} lỗi · {critical} nghiêm trọng mở · {missingPhotos} thiếu ảnh nghiệm thu · {overdue} quá hạn',
  'teamwork.punchHandover.vy.statsHandoversLine':
    'Biên bản bàn giao: {total} ({ready} chờ ký · {signed} đã ký)',
  'teamwork.punchHandover.vy.highlightsHeading': 'Tóm tắt điểm chính',
  'teamwork.punchHandover.vy.findingsHeading': 'Phát hiện rủi ro ({count})',
  'teamwork.punchHandover.vy.findingsEmpty': 'Không phát hiện rủi ro đáng chú ý nào trong phạm vi đã quét.',
  'teamwork.punchHandover.vy.severity.critical': 'Nghiêm trọng',
  'teamwork.punchHandover.vy.severity.warn': 'Cảnh báo',
  'teamwork.punchHandover.vy.severity.info': 'Thông tin',
  'teamwork.punchHandover.vy.priority.high': 'Ưu tiên cao',
  'teamwork.punchHandover.vy.priority.medium': 'Ưu tiên vừa',
  'teamwork.punchHandover.vy.priority.low': 'Ưu tiên thấp',
  'teamwork.punchHandover.vy.kind.create_remediation_task': 'Tạo việc khắc phục',
  'teamwork.punchHandover.vy.kind.add_punch_item_draft': 'Tạo lỗi nháp mới',
  'teamwork.punchHandover.vy.flag.NO_PUNCH_OR_HANDOVERS': 'Chưa có lỗi hoặc biên bản',
  'teamwork.punchHandover.vy.flag.READY_FOR_SIGN_OFF': 'Đủ điều kiện ký bàn giao',
  'teamwork.punchHandover.vy.flag.OPEN_CRITICAL_SNAGS': 'Còn lỗi nghiêm trọng đang mở',
  'teamwork.punchHandover.vy.flag.MISSING_VERIFICATION_PHOTO': 'Thiếu ảnh nghiệm thu',
  'teamwork.punchHandover.vy.flag.OVERDUE_PUNCH_ITEMS': 'Có lỗi quá hạn khắc phục',
  'teamwork.punchHandover.vy.flag.UNASSIGNED_OPEN_SNAG': 'Lỗi mở chưa giao người xử lý',
  'teamwork.punchHandover.vy.flag.READY_FOR_VERIFY_BACKLOG': 'Tồn đọng lỗi chờ nghiệm thu',
  'teamwork.punchHandover.vy.flag.UNSIGNED_READY_HANDOVER': 'Biên bản sẵn sàng nhưng chưa ký',
  'teamwork.punchHandover.vy.flag.HANDOVER_READY_WITH_OPEN_CRITICAL':
    'Biên bản sẵn sàng khi còn lỗi nghiêm trọng',
  'teamwork.punchHandover.vy.flag.HANDOVER_MISSING_CLIENT_DETAILS': 'Biên bản thiếu thông tin khách',
  'teamwork.punchHandover.vy.flag.STALE_READY_HANDOVER': 'Biên bản chờ ký quá hạn',
  'teamwork.punchHandover.vy.flag.NO_HANDOVER_DRAFT': 'Chưa lập biên bản bàn giao',
  'teamwork.punchHandover.vy.checklistHeading': 'Danh mục kiểm tra bàn giao (bản nháp)',
  'teamwork.punchHandover.vy.copyChecklistBtn': 'Sao chép danh mục bàn giao',
  'teamwork.punchHandover.vy.copiedChecklistToast': 'Đã sao chép danh mục bàn giao vào bộ nhớ tạm.',
  'teamwork.punchHandover.vy.copyChecklistFailed': 'Không sao chép được nội dung. Hãy thử lại.',
  'teamwork.punchHandover.vy.checklistNoAutoSend':
    'Bản nháp chỉ để bạn sao chép kiểm tra, ứng dụng không bao giờ tự gửi tin nhắn ra ngoài.',
  'teamwork.punchHandover.vy.proposalsHeading': 'Đề xuất hành động ({count})',
  'teamwork.punchHandover.vy.proposalsEmpty': 'Không có đề xuất hành động mới.',
  'teamwork.punchHandover.vy.memberReadOnlyHint':
    'Chỉ quản lý dự án mới có quyền áp dụng đề xuất từ {gm}.',
  'teamwork.punchHandover.vy.archivedApplyDisabled':
    'Dự án đã lưu trữ nên không thể áp dụng đề xuất mới.',
  'teamwork.punchHandover.vy.proposalPreviewHeading': 'Nội dung sẽ được lưu khi xác nhận',
  'teamwork.punchHandover.vy.proposalFieldTitle': 'Tiêu đề: {value}',
  'teamwork.punchHandover.vy.proposalFieldSeverity': 'Mức độ: {value}',
  'teamwork.punchHandover.vy.proposalFieldPriority': 'Ưu tiên: {value}',
  'teamwork.punchHandover.vy.proposalFieldLocation': 'Vị trí: {value}',
  'teamwork.punchHandover.vy.proposalFieldDescription': 'Mô tả: {value}',
  'teamwork.punchHandover.vy.applyTaskBtn': 'Duyệt & tạo việc khắc phục',
  'teamwork.punchHandover.vy.applyPunchBtn': 'Duyệt & tạo lỗi nháp',
  'teamwork.punchHandover.vy.proposalAppliedTaskBadge': 'Đã tạo việc khắc phục',
  'teamwork.punchHandover.vy.proposalAppliedPunchBadge': 'Đã tạo lỗi nháp',
  'teamwork.punchHandover.vy.applyConfirmTitle': 'Xác nhận áp dụng đề xuất từ {gm}?',
  'teamwork.punchHandover.vy.applyConfirmBody':
    'Loại: {kind}\nTiêu đề: {title}\nMức độ: {severity} · Ưu tiên: {priority}\nVị trí: {location}\nMô tả: {description}\n\nThao tác này không ký/hủy biên bản hay tự nghiệm thu/xóa lỗi.',
  'teamwork.punchHandover.vy.applyConfirmLocationNone': '(không có)',
  'teamwork.punchHandover.vy.applyConfirmProceed': 'Xác nhận tạo',
  'teamwork.punchHandover.vy.proposalAppliedTaskFeedback':
    'Đã tạo việc khắc phục từ đề xuất của {gm}.',
  'teamwork.punchHandover.vy.proposalAppliedPunchFeedback':
    'Đã tạo hạng mục lỗi nháp từ đề xuất của {gm}.',
} as const;

const en: Record<keyof typeof vi, string> = {
  // Entry & Sheet Header
  'teamwork.punchHandover.trigger': 'Punch & Handover',
  'teamwork.punchHandover.triggerA11y': 'Open punch list and client handover for project {name}',
  'teamwork.punchHandover.title': 'Punch & Handover',
  'teamwork.punchHandover.back': 'Back to project',
  'teamwork.punchHandover.refresh': 'Refresh',
  'teamwork.punchHandover.loading': 'Loading punch list and client handovers...',
  'teamwork.punchHandover.loadingDetail': 'Loading details...',
  'teamwork.punchHandover.loadMore': 'Load more punch items',
  'teamwork.punchHandover.loadingMore': 'Loading more...',
  'teamwork.punchHandover.tab.punch': 'Punch list ({count})',
  'teamwork.punchHandover.tab.handovers': 'Handovers ({count})',
  'teamwork.punchHandover.viewerBanner':
    'Read-only viewer mode. You can inspect punch items and handover certificates, but cannot edit or run {gm}.',
  'teamwork.punchHandover.memberBanner':
    'Field member mode. You can log punch items, attach site photos, and view {gm} readiness output; project managers verify/waive items, sign handovers, and apply proposals.',
  'teamwork.punchHandover.archivedBanner':
    'This project is archived (read-only). You can inspect punch and handover history, but cannot make changes.',
  'teamwork.punchHandover.offlineBanner':
    'Offline or read-only mode. You can still queue new punch items and site photos locally for idempotent sync once back online.',
  'teamwork.punchHandover.offlineBannerReadOnly':
    'Offline or read-only mode. Server data will refresh once you are back online.',
  'teamwork.punchHandover.offlineWriteBlocked':
    'A live server connection is required for this action or to run {gm}.',
  'teamwork.punchHandover.retryConnection': 'Retry connection',

  // Summary KPIs & Readiness Overview
  'teamwork.punchHandover.kpi.heading': 'Punch & handover readiness overview',
  'teamwork.punchHandover.kpi.readinessReady': 'Ready for handover',
  'teamwork.punchHandover.kpi.readinessBlocked': 'Open critical snags block handover',
  'teamwork.punchHandover.kpi.readinessCaution': 'Open punch items remain before handover',
  'teamwork.punchHandover.kpi.statusCounts':
    '{total} items ({open} open · {inProgress} in progress · {ready} ready for verify · {verified} verified · {waived} waived)',
  'teamwork.punchHandover.kpi.openCritical': 'Open critical: {count}',
  'teamwork.punchHandover.kpi.overdue': 'Overdue: {count}',
  'teamwork.punchHandover.kpi.photos': 'Site photos: {count}',

  // Filters & Statuses (Punch Items)
  'teamwork.punchHandover.filter.all': 'All',
  'teamwork.punchHandover.punchStatus.open': 'Open',
  'teamwork.punchHandover.punchStatus.in_progress': 'In progress',
  'teamwork.punchHandover.punchStatus.ready_for_verify': 'Ready for verify',
  'teamwork.punchHandover.punchStatus.verified': 'Verified',
  'teamwork.punchHandover.punchStatus.waived': 'Waived',
  'teamwork.punchHandover.severity.critical': 'Critical',
  'teamwork.punchHandover.severity.major': 'Major',
  'teamwork.punchHandover.severity.minor': 'Minor',
  'teamwork.punchHandover.searchPlaceholder': 'Search code, title, location...',
  'teamwork.punchHandover.searchA11y': 'Search project punch items',
  'teamwork.punchHandover.searchClear': 'Clear',

  // Punch List & Detail
  'teamwork.punchHandover.punch.listHeading': 'Punch items ({count})',
  'teamwork.punchHandover.punch.emptyTitle': 'No punch items yet',
  'teamwork.punchHandover.punch.emptyBody':
    'Log site snags with location, severity, and before/after/verification photos to verify quality before handover.',
  'teamwork.punchHandover.punch.emptyFilter': 'No punch items match the current filters.',
  'teamwork.punchHandover.punch.locationMeta': 'Location: {location}',
  'teamwork.punchHandover.punch.dueMeta': 'Due: {date}',
  'teamwork.punchHandover.punch.assigneeMeta': 'Assignee: {name}',
  'teamwork.punchHandover.punch.subcontractMeta': 'Subcontract: [{code}] {title}',
  'teamwork.punchHandover.punch.photosMeta': '{count} photos',
  'teamwork.punchHandover.punch.taintedBadge': 'AI drafted',
  'teamwork.punchHandover.punch.lockedBadge': 'Locked',
  'teamwork.punchHandover.punch.selectA11y': 'Open punch item {code} {title}',
  'teamwork.punchHandover.punch.detailHeading': 'Punch item details',
  'teamwork.punchHandover.punch.backToList': 'All punch items',
  'teamwork.punchHandover.punch.descriptionLabel': 'Description',
  'teamwork.punchHandover.punch.resolutionNoteLabel': 'Resolution / verification note',
  'teamwork.punchHandover.punch.verifiedBy': 'Verified by {name} at {time}',
  'teamwork.punchHandover.punch.lockedHint':
    'Verified or waived items are locked from edits. Managers can reopen if additional remediation is needed.',
  'teamwork.punchHandover.punch.transitionsHeading': 'Workflow transitions',

  // Punch Actions & Forms
  'teamwork.punchHandover.action.newPunch': 'Log snag',
  'teamwork.punchHandover.action.editPunch': 'Edit snag',
  'teamwork.punchHandover.action.deletePunch': 'Delete snag',
  'teamwork.punchHandover.action.reloadLatest': 'Reload latest',
  'teamwork.punchHandover.action.cancel': 'Cancel',
  'teamwork.punchHandover.action.save': 'Save changes',
  'teamwork.punchHandover.action.createOnline': 'Save to server',
  'teamwork.punchHandover.action.saveOffline': 'Save to offline queue',
  'teamwork.punchHandover.punch.form.createTitle': 'Log site punch item',
  'teamwork.punchHandover.punch.form.editTitle': 'Edit punch item',
  'teamwork.punchHandover.punch.form.editQueuedTitle': 'Edit queued offline punch item',
  'teamwork.punchHandover.punch.form.codeLabel': 'Code (optional, auto-generated if empty)',
  'teamwork.punchHandover.punch.form.codePlaceholder': 'Example: PL-001',
  'teamwork.punchHandover.punch.form.titleLabel': 'Snag title (required)',
  'teamwork.punchHandover.punch.form.titlePlaceholder': 'Example: Water leak at 3F restroom riser joint',
  'teamwork.punchHandover.punch.form.severityLabel': 'Severity',
  'teamwork.punchHandover.punch.form.criticalDowngradeHint':
    'Only project managers can downgrade a critical snag.',
  'teamwork.punchHandover.punch.form.locationLabel': 'Location / zone (optional)',
  'teamwork.punchHandover.punch.form.locationPlaceholder': 'Example: Floor 3 · Zone B · Grid C4',
  'teamwork.punchHandover.punch.form.dueDateLabel': 'Due date (YYYY-MM-DD, optional)',
  'teamwork.punchHandover.punch.form.assigneeLabel': 'Assignee (optional)',
  'teamwork.punchHandover.punch.form.noAssignee': 'Unassigned',
  'teamwork.punchHandover.punch.form.subcontractLabel': 'Subcontract (optional)',
  'teamwork.punchHandover.punch.form.noSubcontract': 'No subcontract linked',
  'teamwork.punchHandover.punch.form.taskLabel': 'Linked task (optional)',
  'teamwork.punchHandover.punch.form.noTask': 'No task linked',
  'teamwork.punchHandover.punch.form.descriptionLabel': 'Details (optional)',
  'teamwork.punchHandover.punch.form.descriptionPlaceholder': 'Describe site condition and required fix...',
  'teamwork.punchHandover.punch.form.resolutionNoteLabel': 'Resolution note (optional)',
  'teamwork.punchHandover.punch.form.resolutionNotePlaceholder': 'Record remediation details or waiver rationale...',
  'teamwork.punchHandover.punch.form.draftPhotosHeading': 'Queued site photos ({count})',
  'teamwork.punchHandover.punch.form.draftPhotosHint':
    'Photos will upload automatically right after the punch item syncs to the server.',
  'teamwork.punchHandover.punch.form.removeDraftPhoto': 'Remove photo',
  'teamwork.punchHandover.punch.transition.title': 'Transition [{code}] -> {status}',
  'teamwork.punchHandover.punch.transition.noteLabel': 'Resolution / verification note (optional)',
  'teamwork.punchHandover.punch.transition.notePlaceholder':
    'Add site inspection findings or waiver reason...',
  'teamwork.punchHandover.punch.transition.confirmBtn': 'Confirm transition',
  'teamwork.punchHandover.punch.delete.title': 'Delete punch item?',
  'teamwork.punchHandover.punch.delete.body':
    'Delete punch item "{title}" and its attached photos? Verified items cannot be deleted.',
  'teamwork.punchHandover.punch.delete.confirm': 'Delete item',

  // Site Verification Photos
  'teamwork.punchHandover.photos.heading': 'Site verification photos ({count}/{max})',
  'teamwork.punchHandover.photos.empty': 'No site verification photos attached yet.',
  'teamwork.punchHandover.photos.kind.before': 'Before',
  'teamwork.punchHandover.photos.kind.after': 'After',
  'teamwork.punchHandover.photos.kind.verification': 'Verification',
  'teamwork.punchHandover.photos.kindLabel': 'Photo kind',
  'teamwork.punchHandover.photos.captionLabel': 'Photo caption (optional)',
  'teamwork.punchHandover.photos.captionPlaceholder': 'Example: Waterproofed and passed 24h flood test',
  'teamwork.punchHandover.photos.cameraBtn': 'Take photo',
  'teamwork.punchHandover.photos.libraryBtn': 'Choose from library',
  'teamwork.punchHandover.photos.uploading': 'Processing photo...',
  'teamwork.punchHandover.photos.loadingPreview': 'Loading preview...',
  'teamwork.punchHandover.photos.previewFailed': 'Could not load photo preview.',
  'teamwork.punchHandover.photos.retryPreview': 'Retry preview',
  'teamwork.punchHandover.photos.openFullscreenA11y': 'Open full screen photo {name}',
  'teamwork.punchHandover.photos.closeFullscreen': 'Close photo',
  'teamwork.punchHandover.photos.deleteBtn': 'Delete photo',
  'teamwork.punchHandover.photos.deleteTitle': 'Delete verification photo?',
  'teamwork.punchHandover.photos.deleteBody': 'Delete photo "{name}" from this punch item?',
  'teamwork.punchHandover.photos.deleteConfirm': 'Delete photo',
  'teamwork.punchHandover.photos.uploaded': 'Uploaded site verification photo.',
  'teamwork.punchHandover.photos.queued': 'Queued photo offline to upload when back online.',
  'teamwork.punchHandover.photos.partialQueueFailed':
    'Created [{code}], but {failed} attached photo(s) could not be queued. Open the item to re-upload them.',
  'teamwork.punchHandover.photos.deleted': 'Deleted site verification photo.',
  'teamwork.punchHandover.photos.permissionDenied':
    'Camera or photo library permission was denied. Enable it in device Settings.',
  'teamwork.punchHandover.photos.mediaUnavailable':
    'Camera or photo library is not available in this build.',
  'teamwork.punchHandover.photos.limitReached':
    'This punch item has reached the maximum of {max} photos.',
  'teamwork.punchHandover.photos.errorEmpty': 'Photo file is empty. Pick a valid image.',
  'teamwork.punchHandover.photos.errorTooLarge': 'Photo exceeds the 10 MB server limit.',
  'teamwork.punchHandover.photos.errorUnsupported': 'Only JPEG, PNG, or WebP images are supported.',
  'teamwork.punchHandover.photos.errorInvalidSource': 'Could not read the local photo path.',

  // Offline Field Snag & Photo Queue
  'teamwork.punchHandover.queue.heading': 'Offline field queue ({count})',
  'teamwork.punchHandover.queue.badge': '{count} queued',
  'teamwork.punchHandover.queue.subtitle':
    'Saved locally with stable idempotency keys. Sync when back online without creating duplicates.',
  'teamwork.punchHandover.queue.syncNow': 'Sync now ({count})',
  'teamwork.punchHandover.queue.syncing': 'Syncing...',
  'teamwork.punchHandover.queue.status.pending': 'Pending sync',
  'teamwork.punchHandover.queue.status.syncing': 'Syncing',
  'teamwork.punchHandover.queue.status.failed': 'Needs review',
  'teamwork.punchHandover.queue.editBtn': 'Edit draft',
  'teamwork.punchHandover.queue.discardBtn': 'Discard',
  'teamwork.punchHandover.queue.discardTitle': 'Discard queued offline item?',
  'teamwork.punchHandover.queue.discardBody':
    'Remove unsynced item "{name}" from this device? This cannot be undone.',
  'teamwork.punchHandover.queue.discardConfirm': 'Discard item',
  'teamwork.punchHandover.queue.photoItemTitle': 'Photo [{kind}] {name}',
  'teamwork.punchHandover.queue.outcomeUnknownHint':
    'Previous submit lost connection before confirmation. Sync first before editing to avoid duplicates.',
  'teamwork.punchHandover.queue.idempotencyExpiredHint':
    'Server idempotency keys expire after 7 days and this draft passed the 6-day safety limit. Check the server list first, then discard or re-create manually.',
  'teamwork.punchHandover.queue.savedOffline':
    'Saved punch item to the offline queue. It will sync without duplicates when back online.',
  'teamwork.punchHandover.queue.networkFallbackSaved':
    'Network dropped while submitting. Saved to the offline queue with the same idempotency key.',
  'teamwork.punchHandover.queue.draftUpdated': 'Updated queued offline punch item draft.',
  'teamwork.punchHandover.queue.draftAlreadySyncing':
    'This draft is already syncing or has been sent. Close this form and inspect the server list.',
  'teamwork.punchHandover.queue.draftDiscarded': 'Discarded queued offline item.',
  'teamwork.punchHandover.queue.syncDone': 'Synced {synced} queued item(s) to the server.',
  'teamwork.punchHandover.queue.syncPartial':
    'Synced {synced} item(s); {remaining} still pending retry or review.',
  'teamwork.punchHandover.queue.syncStillOffline':
    'Server is still unreachable. Queued items remain safely saved offline.',
  'teamwork.punchHandover.queue.queueFull':
    'Offline queue is full (max {max} items). Sync or discard existing items first.',
  'teamwork.punchHandover.queue.tooLarge':
    'Offline queue exceeds secure device storage capacity. Shorten text or sync existing items first.',
  'teamwork.punchHandover.queue.disconnectWarning':
    '{count} unsynced punch item(s) or verification photo(s) are still in the offline queue. Disconnecting will permanently erase them from this device.',
  'teamwork.punchHandover.queue.attemptsMeta': '{attempts} sync attempt(s)',

  // Client Handovers Tab
  'teamwork.punchHandover.handoverStatus.draft': 'Draft',
  'teamwork.punchHandover.handoverStatus.ready': 'Ready for sign-off',
  'teamwork.punchHandover.handoverStatus.signed': 'Signed',
  'teamwork.punchHandover.handoverStatus.voided': 'Voided',
  'teamwork.punchHandover.handover.listHeading': 'Client handover certificates ({count})',
  'teamwork.punchHandover.handover.emptyTitle': 'No handover certificates yet',
  'teamwork.punchHandover.handover.emptyBody':
    'Create a handover certificate as the site nears completion, review critical snags, and record client sign-off.',
  'teamwork.punchHandover.handover.emptyFilter': 'No handover certificates match the current filter.',
  'teamwork.punchHandover.handover.dateMeta': 'Handover date: {date}',
  'teamwork.punchHandover.handover.clientMeta': 'Client: {name}',
  'teamwork.punchHandover.handover.contactMeta': 'Contact: {contact}',
  'teamwork.punchHandover.handover.signedByMeta': 'Signed by client: {name}',
  'teamwork.punchHandover.handover.signedAtMeta': 'Signed at: {time}',
  'teamwork.punchHandover.handover.portalVisibleBadge': 'Portal visible',
  'teamwork.punchHandover.handover.portalHiddenBadge': 'Internal only',
  'teamwork.punchHandover.handover.openCriticalAckBadge': 'Open critical snags acknowledged',
  'teamwork.punchHandover.handover.signedImmutableHint':
    'Signed handover certificates are permanently locked for audit integrity and cannot be edited, voided, or deleted.',
  'teamwork.punchHandover.handover.selectA11y': 'Open handover certificate {number} {title}',
  'teamwork.punchHandover.handover.detailHeading': 'Handover certificate details',
  'teamwork.punchHandover.handover.backToList': 'All handovers',
  'teamwork.punchHandover.handover.scopeLabel': 'Handover scope',
  'teamwork.punchHandover.handover.action.new': 'New handover',
  'teamwork.punchHandover.handover.action.edit': 'Edit handover',
  'teamwork.punchHandover.handover.action.markReady': 'Mark ready',
  'teamwork.punchHandover.handover.action.sign': 'Record client sign-off',
  'teamwork.punchHandover.handover.action.void': 'Void handover',
  'teamwork.punchHandover.handover.action.delete': 'Delete draft',
  'teamwork.punchHandover.handover.action.togglePortalOn': 'Show on Client Portal',
  'teamwork.punchHandover.handover.action.togglePortalOff': 'Hide from Client Portal',
  'teamwork.punchHandover.handover.form.createTitle': 'Create client handover certificate',
  'teamwork.punchHandover.handover.form.editTitle': 'Edit handover certificate',
  'teamwork.punchHandover.handover.form.numberLabel': 'Certificate number (optional, auto-generated)',
  'teamwork.punchHandover.handover.form.numberPlaceholder': 'Example: HO-2026-001',
  'teamwork.punchHandover.handover.form.titleLabel': 'Certificate title (required)',
  'teamwork.punchHandover.handover.form.titlePlaceholder': 'Example: Phase 1 Fit-Out Acceptance Certificate',
  'teamwork.punchHandover.handover.form.dateLabel': 'Handover date (YYYY-MM-DD, required)',
  'teamwork.punchHandover.handover.form.clientNameLabel': 'Client / owner name',
  'teamwork.punchHandover.handover.form.clientNamePlaceholder': 'Example: Minh Khang Co., Ltd.',
  'teamwork.punchHandover.handover.form.clientContactLabel': 'Client representative / contact',
  'teamwork.punchHandover.handover.form.clientContactPlaceholder': 'Example: Mr. Tuan - 0909...',
  'teamwork.punchHandover.handover.form.scopeLabel': 'Scope summary & handover notes',
  'teamwork.punchHandover.handover.form.scopePlaceholder': 'Describe accepted deliverables, drawings, warranty terms...',
  'teamwork.punchHandover.handover.form.portalVisibleLabel':
    'Show on Client Portal (when status is Ready or Signed)',
  'teamwork.punchHandover.handover.readyDialog.title': 'Mark handover ready for sign-off?',
  'teamwork.punchHandover.handover.readyDialog.description':
    'Confirm certificate "{title}" is ready for client review and sign-off.',
  'teamwork.punchHandover.handover.readyDialog.confirmBtn': 'Confirm mark ready',
  'teamwork.punchHandover.handover.signDialog.title': 'Record client handover sign-off',
  'teamwork.punchHandover.handover.signDialog.humanNotice':
    'Human sign-off confirmation by a project manager. Once signed, this certificate is permanently locked and cannot be edited or voided.',
  'teamwork.punchHandover.handover.signDialog.signedByLabel': 'Client signer full name (required)',
  'teamwork.punchHandover.handover.signDialog.signedByPlaceholder': 'Example: Nguyen Van An - Client Rep',
  'teamwork.punchHandover.handover.signDialog.confirmBtn': 'Confirm sign-off',
  'teamwork.punchHandover.handover.openCriticalWarning':
    'Warning: {count} open critical punch item(s) remain unresolved. Explicit acknowledgment is required to proceed.',
  'teamwork.punchHandover.handover.openCriticalAckCheckbox':
    'I acknowledge {count} open critical punch item(s) remain and still confirm proceeding.',
  'teamwork.punchHandover.handover.voidDialog.title': 'Void handover certificate?',
  'teamwork.punchHandover.handover.voidDialog.body':
    'Void certificate "{title}"? It will automatically be hidden from the Client Portal.',
  'teamwork.punchHandover.handover.voidDialog.confirm': 'Void certificate',
  'teamwork.punchHandover.handover.deleteDialog.title': 'Delete draft handover?',
  'teamwork.punchHandover.handover.deleteDialog.body':
    'Delete draft certificate "{title}"? This cannot be undone.',
  'teamwork.punchHandover.handover.deleteDialog.confirm': 'Delete draft',

  // Feedbacks & Errors
  'teamwork.punchHandover.feedback.punchCreated': 'Created punch item [{code}].',
  'teamwork.punchHandover.feedback.punchUpdated': 'Updated punch item [{code}].',
  'teamwork.punchHandover.feedback.punchTransitioned':
    'Transitioned [{code}] to {status}.',
  'teamwork.punchHandover.feedback.punchDeleted': 'Deleted punch item.',
  'teamwork.punchHandover.feedback.handoverCreated': 'Created handover certificate [{number}].',
  'teamwork.punchHandover.feedback.handoverUpdated': 'Updated handover certificate [{number}].',
  'teamwork.punchHandover.feedback.handoverReady': 'Marked handover [{number}] ready for sign-off.',
  'teamwork.punchHandover.feedback.handoverSigned': 'Recorded client sign-off for [{number}].',
  'teamwork.punchHandover.feedback.handoverVoided': 'Voided handover certificate [{number}].',
  'teamwork.punchHandover.feedback.handoverDeleted': 'Deleted draft handover certificate.',
  'teamwork.punchHandover.feedback.portalUpdated': 'Updated Client Portal visibility.',
  'teamwork.punchHandover.error.generic': 'Could not load or update punch/handover data. Try again.',
  'teamwork.punchHandover.error.stalePunch':
    'This punch item was updated elsewhere. Tap "Reload latest" and review before saving.',
  'teamwork.punchHandover.error.staleHandover':
    'This handover certificate was updated elsewhere. Tap "Reload latest" and review before saving.',
  'teamwork.punchHandover.error.punchLocked':
    'Verified or waived punch items cannot be edited or deleted.',
  'teamwork.punchHandover.error.handoverSignedImmutable':
    'Signed handover certificates are immutable and cannot be edited, voided, or deleted.',
  'teamwork.punchHandover.error.handoverLocked':
    'This handover certificate is locked in its current state and cannot be modified or deleted.',
  'teamwork.punchHandover.error.openCriticalRequired':
    'Acknowledge the open critical punch items checkbox before proceeding.',
  'teamwork.punchHandover.error.codeExists': 'A punch item with this code already exists.',
  'teamwork.punchHandover.error.handoverNumberExists': 'A handover with this number already exists.',
  'teamwork.punchHandover.error.titleRequired': 'Please enter a title.',
  'teamwork.punchHandover.error.codeInvalid':
    'Code must start with a letter or digit and use only letters, digits, ., _, or -.',
  'teamwork.punchHandover.error.dateInvalid': 'Date must be a valid YYYY-MM-DD value.',
  'teamwork.punchHandover.error.signedByRequired': 'Please enter the client signer full name.',
  'teamwork.punchHandover.error.restricted': 'You do not have permission to perform this action.',

  // Click-Only @Vy Handover Readiness & Snag Triage Advisor
  'teamwork.punchHandover.vy.heading': 'Handover Readiness Advisor with {gm}',
  'teamwork.punchHandover.vy.subtitle':
    'Runs strictly on tap. Audits open critical snags, missing verification photos, overdue items, and handover certificates.',
  'teamwork.punchHandover.vy.scopeAll': 'Whole project',
  'teamwork.punchHandover.vy.scopeSelectedPunch': 'Selected snag',
  'teamwork.punchHandover.vy.scopeSelectedHandover': 'Selected handover',
  'teamwork.punchHandover.vy.runBtn': 'Assess readiness with {gm}',
  'teamwork.punchHandover.vy.refreshBtn': 'Re-run assessment with {gm}',
  'teamwork.punchHandover.vy.running': 'Assessing punch items and handovers...',
  'teamwork.punchHandover.vy.idleHint':
    'Not run yet. Tap the button above to have {gm} assess handover readiness (never runs automatically on open or filter change).',
  'teamwork.punchHandover.vy.badgeAi': 'AI ({gm})',
  'teamwork.punchHandover.vy.badgeDeterministic': 'Deterministic checks',
  'teamwork.punchHandover.vy.verdict.ready': 'Ready for sign-off',
  'teamwork.punchHandover.vy.verdict.caution': 'Action needed',
  'teamwork.punchHandover.vy.verdict.blocked': 'Blocked for handover',
  'teamwork.punchHandover.vy.humanApprovalNotice':
    'Output from {gm} is advisory only and requires human approval. Applying a proposal only creates a remediation task or draft punch item, and never signs/voids handovers or verifies/waives/deletes punch items.',
  'teamwork.punchHandover.vy.aiState.off': 'AI is off. Showing deterministic readiness checks.',
  'teamwork.punchHandover.vy.aiState.paused': 'AI is paused. Showing deterministic readiness checks.',
  'teamwork.punchHandover.vy.aiState.budget': 'AI budget reached. Showing deterministic readiness checks.',
  'teamwork.punchHandover.vy.aiState.forbidden': 'AI not permitted. Showing deterministic readiness checks.',
  'teamwork.punchHandover.vy.aiState.busy': 'AI is busy. Showing deterministic readiness checks.',
  'teamwork.punchHandover.vy.aiState.refused': 'AI refused the request. Showing deterministic readiness checks.',
  'teamwork.punchHandover.vy.aiState.unavailable': 'AI is unavailable. Showing deterministic readiness checks.',
  'teamwork.punchHandover.vy.statsLine':
    '{total} snags · {critical} open critical · {missingPhotos} missing photos · {overdue} overdue',
  'teamwork.punchHandover.vy.statsHandoversLine':
    'Handovers: {total} ({ready} ready · {signed} signed)',
  'teamwork.punchHandover.vy.highlightsHeading': 'Key highlights',
  'teamwork.punchHandover.vy.findingsHeading': 'Readiness findings ({count})',
  'teamwork.punchHandover.vy.findingsEmpty': 'No risk findings detected in the scanned scope.',
  'teamwork.punchHandover.vy.severity.critical': 'Critical',
  'teamwork.punchHandover.vy.severity.warn': 'Warning',
  'teamwork.punchHandover.vy.severity.info': 'Info',
  'teamwork.punchHandover.vy.priority.high': 'High priority',
  'teamwork.punchHandover.vy.priority.medium': 'Medium priority',
  'teamwork.punchHandover.vy.priority.low': 'Low priority',
  'teamwork.punchHandover.vy.kind.create_remediation_task': 'Create remediation task',
  'teamwork.punchHandover.vy.kind.add_punch_item_draft': 'Add draft punch item',
  'teamwork.punchHandover.vy.flag.NO_PUNCH_OR_HANDOVERS': 'No punch items or handovers',
  'teamwork.punchHandover.vy.flag.READY_FOR_SIGN_OFF': 'Ready for client sign-off',
  'teamwork.punchHandover.vy.flag.OPEN_CRITICAL_SNAGS': 'Open critical snags',
  'teamwork.punchHandover.vy.flag.MISSING_VERIFICATION_PHOTO': 'Missing verification photo',
  'teamwork.punchHandover.vy.flag.OVERDUE_PUNCH_ITEMS': 'Overdue punch items',
  'teamwork.punchHandover.vy.flag.UNASSIGNED_OPEN_SNAG': 'Unassigned open snag',
  'teamwork.punchHandover.vy.flag.READY_FOR_VERIFY_BACKLOG': 'Ready-for-verify backlog',
  'teamwork.punchHandover.vy.flag.UNSIGNED_READY_HANDOVER': 'Unsigned ready handover',
  'teamwork.punchHandover.vy.flag.HANDOVER_READY_WITH_OPEN_CRITICAL':
    'Handover ready with open critical snags',
  'teamwork.punchHandover.vy.flag.HANDOVER_MISSING_CLIENT_DETAILS': 'Handover missing client details',
  'teamwork.punchHandover.vy.flag.STALE_READY_HANDOVER': 'Stale ready handover',
  'teamwork.punchHandover.vy.flag.NO_HANDOVER_DRAFT': 'No handover certificate drafted',
  'teamwork.punchHandover.vy.checklistHeading': 'Handover walkthrough checklist (draft)',
  'teamwork.punchHandover.vy.copyChecklistBtn': 'Copy handover checklist',
  'teamwork.punchHandover.vy.copiedChecklistToast': 'Copied handover checklist to clipboard.',
  'teamwork.punchHandover.vy.copyChecklistFailed': 'Could not copy checklist. Try again.',
  'teamwork.punchHandover.vy.checklistNoAutoSend':
    'This draft is for manual copy and review only; the app never sends messages automatically.',
  'teamwork.punchHandover.vy.proposalsHeading': 'Proposed actions ({count})',
  'teamwork.punchHandover.vy.proposalsEmpty': 'No new action proposals.',
  'teamwork.punchHandover.vy.memberReadOnlyHint':
    'Only project managers can apply proposals from {gm}.',
  'teamwork.punchHandover.vy.archivedApplyDisabled':
    'This project is archived so new proposals cannot be applied.',
  'teamwork.punchHandover.vy.proposalPreviewHeading': 'Details that will be saved upon approval',
  'teamwork.punchHandover.vy.proposalFieldTitle': 'Title: {value}',
  'teamwork.punchHandover.vy.proposalFieldSeverity': 'Severity: {value}',
  'teamwork.punchHandover.vy.proposalFieldPriority': 'Priority: {value}',
  'teamwork.punchHandover.vy.proposalFieldLocation': 'Location: {value}',
  'teamwork.punchHandover.vy.proposalFieldDescription': 'Description: {value}',
  'teamwork.punchHandover.vy.applyTaskBtn': 'Approve & create task',
  'teamwork.punchHandover.vy.applyPunchBtn': 'Approve & add draft snag',
  'teamwork.punchHandover.vy.proposalAppliedTaskBadge': 'Remediation task created',
  'teamwork.punchHandover.vy.proposalAppliedPunchBadge': 'Draft snag created',
  'teamwork.punchHandover.vy.applyConfirmTitle': 'Approve and apply proposal from {gm}?',
  'teamwork.punchHandover.vy.applyConfirmBody':
    'Kind: {kind}\nTitle: {title}\nSeverity: {severity} · Priority: {priority}\nLocation: {location}\nDescription: {description}\n\nThis never signs/voids handovers or verifies/waives/deletes punch items.',
  'teamwork.punchHandover.vy.applyConfirmLocationNone': '(none)',
  'teamwork.punchHandover.vy.applyConfirmProceed': 'Confirm create',
  'teamwork.punchHandover.vy.proposalAppliedTaskFeedback':
    'Created remediation task from {gm} proposal.',
  'teamwork.punchHandover.vy.proposalAppliedPunchFeedback':
    'Added draft punch item from {gm} proposal.',
};

export const PUNCH_HANDOVER_MESSAGES_VI = vi;
export const PUNCH_HANDOVER_MESSAGES_EN = en;
