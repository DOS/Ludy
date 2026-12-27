// SPDX-License-Identifier: AGPL-3.0-only
// Vietnamese and English copy for Mobile Project Equipment, Machinery & Shared Tool
// Check-Out / Return Log, Condition Photos, Offline Queue, and Click-Only Metered
// @{gm} Equipment Advisor (Wave 44A Slice 1, issue #13005).
// Uses {gm} placeholder only (zero hardcoded coworker name), zero em/en dashes,
// every string <= 140 chars, and 100% key + placeholder parity across locales.

const vi = {
  // Entry & Sheet Header
  'teamwork.equipment.trigger': 'Thiết bị & Máy móc',
  'teamwork.equipment.triggerA11y': 'Mở sổ mượn trả thiết bị và máy móc cho dự án {name}',
  'teamwork.equipment.title': 'Thiết bị & Máy móc',
  'teamwork.equipment.back': 'Quay lại dự án',
  'teamwork.equipment.refresh': 'Làm mới',
  'teamwork.equipment.loading': 'Đang tải danh sách phiếu mượn và thiết bị...',
  'teamwork.equipment.loadingDetail': 'Đang tải chi tiết...',
  'teamwork.equipment.loadMoreCheckouts': 'Tải thêm phiếu mượn',
  'teamwork.equipment.loadMoreAssets': 'Tải thêm thiết bị',
  'teamwork.equipment.loadingMore': 'Đang tải thêm...',
  'teamwork.equipment.tab.checkouts': 'Phiếu mượn ({count})',
  'teamwork.equipment.tab.catalog': 'Danh mục ({count})',
  'teamwork.equipment.viewerBanner':
    'Chế độ chỉ xem. Bạn theo dõi được sổ mượn thiết bị nhưng không chỉnh sửa, không xem giá thuê và không chạy {gm}.',
  'teamwork.equipment.memberBanner':
    'Chế độ thành viên dự án. Chi phí thuê được ẩn; bạn có thể xem sổ mượn và chạy {gm}, còn quản lý xử lý mượn trả.',
  'teamwork.equipment.archivedBanner':
    'Dự án đã lưu trữ. Vẫn cho phép trả hoặc hủy phiếu đang mượn để giải phóng thiết bị, nhưng không ghi chi phí mới.',
  'teamwork.equipment.templateBanner':
    'Đây là dự án mẫu nên bị khóa mượn trả thiết bị và ghi nhận chi phí.',
  'teamwork.equipment.offlineBanner':
    'Đang ngoại tuyến. Bạn vẫn lưu được phiếu mượn, trả thiết bị và ảnh tình trạng vào hàng đợi để đồng bộ khi có mạng.',
  'teamwork.equipment.offlineBannerReadOnly':
    'Đang ngoại tuyến hoặc chỉ đọc. Dữ liệu máy chủ sẽ tự tải lại khi có kết nối mạng.',
  'teamwork.equipment.offlineWriteBlocked':
    'Cần kết nối mạng trực tiếp tới máy chủ để thực hiện thao tác này hoặc chạy {gm}.',
  'teamwork.equipment.retryConnection': 'Thử kết nối lại',

  // KPI Summary Strip
  'teamwork.equipment.kpi.heading': 'Tổng quan thiết bị & phiếu mượn',
  'teamwork.equipment.kpi.active': 'Đang mượn: {count}',
  'teamwork.equipment.kpi.overdue': 'Quá hạn: {count}',
  'teamwork.equipment.kpi.returned': 'Đã trả: {count}',
  'teamwork.equipment.kpi.lostDamaged': 'Hư/mất: {count}',
  'teamwork.equipment.kpi.assetsSummary':
    'Kho công ty: {total} ({available} sẵn sàng · {checkedOut} đang mượn · {maintenance} bảo trì)',
  'teamwork.equipment.kpi.rentalSpend': 'Chi phí thuê tích lũy: {value}',
  'teamwork.equipment.kpi.rentalSpendZero': 'Chưa phát sinh chi phí thuê',
  'teamwork.equipment.kpi.rentalRedacted': 'Chi phí thuê chỉ hiển thị cho quản lý dự án.',

  // Filters & Search
  'teamwork.equipment.filter.all': 'Tất cả',
  'teamwork.equipment.filter.overdueOnly': 'Chỉ quá hạn',
  'teamwork.equipment.searchCheckoutsPlaceholder': 'Tìm mã phiếu, tên máy, người giữ...',
  'teamwork.equipment.searchCheckoutsA11y': 'Tìm kiếm phiếu mượn thiết bị trong dự án',
  'teamwork.equipment.searchAssetsPlaceholder': 'Tìm mã thiết bị, tên, số sê-ri...',
  'teamwork.equipment.searchAssetsA11y': 'Tìm kiếm thiết bị trong danh mục công ty',
  'teamwork.equipment.searchClear': 'Xóa tìm',

  // Enums: Categories, Ownership, Asset Status, Checkout Status, Conditions
  'teamwork.equipment.category.machinery': 'Máy móc thi công',
  'teamwork.equipment.category.power_tool': 'Dụng cụ điện',
  'teamwork.equipment.category.measuring': 'Thiết bị đo đạc',
  'teamwork.equipment.category.vehicle': 'Phương tiện',
  'teamwork.equipment.category.scaffolding': 'Giàn giáo / Cốp pha',
  'teamwork.equipment.category.av_event': 'Âm thanh / Sự kiện',
  'teamwork.equipment.category.other': 'Khác',
  'teamwork.equipment.ownership.owned': 'Sở hữu công ty',
  'teamwork.equipment.ownership.rented': 'Thuê ngoài',
  'teamwork.equipment.assetStatus.available': 'Sẵn sàng',
  'teamwork.equipment.assetStatus.checked_out': 'Đang mượn',
  'teamwork.equipment.assetStatus.maintenance': 'Bảo trì',
  'teamwork.equipment.assetStatus.retired': 'Ngưng dùng',
  'teamwork.equipment.checkoutStatus.checked_out': 'Đang mượn',
  'teamwork.equipment.checkoutStatus.returned': 'Đã trả',
  'teamwork.equipment.checkoutStatus.lost_damaged': 'Hư hỏng / Mất',
  'teamwork.equipment.checkoutStatus.cancelled': 'Đã hủy',
  'teamwork.equipment.condition.good': 'Tốt',
  'teamwork.equipment.condition.fair': 'Bình thường',
  'teamwork.equipment.condition.damaged': 'Hư hỏng',
  'teamwork.equipment.outcome.returned': 'Trả thiết bị',
  'teamwork.equipment.outcome.lost_damaged': 'Báo hư hỏng / Mất',

  // Check-Outs List & Detail
  'teamwork.equipment.checkouts.heading': 'Danh sách phiếu mượn ({count})',
  'teamwork.equipment.checkouts.emptyTitle': 'Chưa có phiếu mượn thiết bị nào',
  'teamwork.equipment.checkouts.emptyBody':
    'Ghi nhận mượn máy móc, dụng cụ dùng chung kèm người giữ, hạn trả và ảnh kiểm tra tình trạng.',
  'teamwork.equipment.checkouts.emptyFilter': 'Không có phiếu mượn nào khớp bộ lọc hiện tại.',
  'teamwork.equipment.checkouts.overdueBadge': 'Quá hạn trả',
  'teamwork.equipment.checkouts.expenseRecordedBadge': 'Đã ghi chi phí',
  'teamwork.equipment.checkouts.custodianMeta': 'Người giữ: {name}',
  'teamwork.equipment.checkouts.checkedOutMeta': 'Mượn lúc: {time}',
  'teamwork.equipment.checkouts.expectedReturnMeta': 'Hạn trả: {date}',
  'teamwork.equipment.checkouts.returnedAtMeta': 'Trả lúc: {time}',
  'teamwork.equipment.checkouts.rateMeta': 'Giá thuê/ngày: {rate}',
  'teamwork.equipment.checkouts.rentalMeta': '{days} ngày · Tổng thuê: {total}',
  'teamwork.equipment.checkouts.rentalDaysOnly': 'Thời gian thuê: {days} ngày',
  'teamwork.equipment.checkouts.photosMeta': '{count} ảnh',
  'teamwork.equipment.checkouts.selectA11y': 'Mở chi tiết phiếu mượn {number} {name}',
  'teamwork.equipment.checkouts.detailHeading': 'Chi tiết phiếu mượn thiết bị',
  'teamwork.equipment.checkouts.backToList': 'Danh sách phiếu mượn',
  'teamwork.equipment.checkouts.checkoutConditionLabel': 'Tình trạng lúc giao: {value}',
  'teamwork.equipment.checkouts.returnConditionLabel': 'Tình trạng lúc trả: {value}',
  'teamwork.equipment.checkouts.checkoutNoteLabel': 'Ghi chú khi giao',
  'teamwork.equipment.checkouts.returnNoteLabel': 'Ghi chú khi trả / hư hỏng',

  // Actions & Check-Out Forms
  'teamwork.equipment.action.newCheckout': 'Tạo phiếu mượn',
  'teamwork.equipment.action.editCheckout': 'Sửa phiếu mượn',
  'teamwork.equipment.action.returnCheckout': 'Trả / Báo hư mất',
  'teamwork.equipment.action.cancelCheckout': 'Hủy phiếu mượn',
  'teamwork.equipment.action.newAsset': 'Thêm thiết bị',
  'teamwork.equipment.action.editAsset': 'Sửa thiết bị',
  'teamwork.equipment.action.deleteAsset': 'Xóa thiết bị',
  'teamwork.equipment.action.checkoutAsset': 'Mượn thiết bị này',
  'teamwork.equipment.action.reloadLatest': 'Tải bản mới nhất',
  'teamwork.equipment.action.cancel': 'Hủy',
  'teamwork.equipment.action.save': 'Lưu thay đổi',
  'teamwork.equipment.action.createOnline': 'Lưu lên máy chủ',
  'teamwork.equipment.action.saveOffline': 'Lưu vào hàng đợi ngoại tuyến',

  'teamwork.equipment.checkoutForm.createTitle': 'Tạo phiếu mượn thiết bị',
  'teamwork.equipment.checkoutForm.editTitle': 'Sửa phiếu mượn thiết bị',
  'teamwork.equipment.checkoutForm.editQueuedTitle': 'Sửa phiếu mượn trong hàng đợi',
  'teamwork.equipment.checkoutForm.assetLabel': 'Chọn thiết bị sẵn sàng (bắt buộc)',
  'teamwork.equipment.checkoutForm.noAvailableAssets':
    'Không còn thiết bị nào ở trạng thái Sẵn sàng trong danh mục công ty.',
  'teamwork.equipment.checkoutForm.numberLabel': 'Mã phiếu (tùy chọn, tự sinh nếu trống)',
  'teamwork.equipment.checkoutForm.numberPlaceholder': 'Ví dụ: TB-2026-001',
  'teamwork.equipment.checkoutForm.memberLabel': 'Thành viên phụ trách (tùy chọn)',
  'teamwork.equipment.checkoutForm.noMember': 'Nhập tên thủ công',
  'teamwork.equipment.checkoutForm.custodianLabel': 'Tên người nhận giữ thiết bị',
  'teamwork.equipment.checkoutForm.custodianPlaceholder': 'Ví dụ: Anh Hùng - Tổ trưởng điện',
  'teamwork.equipment.checkoutForm.expectedReturnLabel': 'Ngày dự kiến trả (YYYY-MM-DD)',
  'teamwork.equipment.checkoutForm.conditionLabel': 'Tình trạng lúc giao',
  'teamwork.equipment.checkoutForm.rateLabel': 'Giá thuê mỗi ngày (tùy chọn)',
  'teamwork.equipment.checkoutForm.currencyLabel': 'Tiền tệ',
  'teamwork.equipment.checkoutForm.noteLabel': 'Ghi chú giao nhận (tùy chọn)',
  'teamwork.equipment.checkoutForm.notePlaceholder': 'Phụ kiện đi kèm, vị trí sử dụng...',
  'teamwork.equipment.checkoutForm.draftPhotosHeading': 'Ảnh tình trạng đính kèm ({count})',
  'teamwork.equipment.checkoutForm.draftPhotosHint':
    'Ảnh sẽ tự động tải lên ngay sau khi phiếu mượn đồng bộ lên máy chủ.',
  'teamwork.equipment.checkoutForm.removeDraftPhoto': 'Gỡ ảnh',

  // Return / Lost-Damaged Modal
  'teamwork.equipment.returnForm.title': 'Trả thiết bị / Báo hư hỏng',
  'teamwork.equipment.returnForm.outcomeLabel': 'Kết quả giao trả',
  'teamwork.equipment.returnForm.conditionLabel': 'Tình trạng lúc trả',
  'teamwork.equipment.returnForm.rentalDaysLabel': 'Số ngày thuê (số nguyên >= 0)',
  'teamwork.equipment.returnForm.rentalPreview': 'Ước tính chi phí thuê: {amount}',
  'teamwork.equipment.returnForm.nextStatusLabel': 'Trạng thái thiết bị sau trả',
  'teamwork.equipment.returnForm.adminStatusHint':
    'Chỉ quản trị viên mới đặt Ngưng dùng hoặc mở lại Sẵn sàng cho máy hư/mất.',
  'teamwork.equipment.returnForm.noteLabel': 'Ghi chú lúc trả (tùy chọn)',
  'teamwork.equipment.returnForm.notePlaceholder': 'Tình trạng thực tế, hư hại cần sửa...',
  'teamwork.equipment.returnForm.recordExpenseLabel':
    'Ghi nhận chi phí thuê vào Chi phí dự án (chỉ khi bạn tự chọn)',
  'teamwork.equipment.returnForm.expenseBillableLabel': 'Đánh dấu có thể xuất hóa đơn cho khách',
  'teamwork.equipment.returnForm.expenseDisabledArchived':
    'Dự án đã lưu trữ nên tắt tự động ghi chi phí thuê.',
  'teamwork.equipment.returnForm.expenseDisabledTemplate':
    'Dự án mẫu nên tắt ghi nhận chi phí thuê.',
  'teamwork.equipment.returnForm.expenseDisabledCurrency':
    'Tiền tệ phiếu ({checkout}) khác tiền tệ dự án ({project}) nên không ghi chi phí.',
  'teamwork.equipment.returnForm.expenseDisabledZero':
    'Tổng chi phí thuê bằng 0 nên không cần tạo dòng chi phí.',
  'teamwork.equipment.returnForm.confirmOnline': 'Xác nhận trả thiết bị',
  'teamwork.equipment.returnForm.confirmOffline': 'Lưu trả vào hàng đợi ngoại tuyến',

  // Cancel Check-Out Modal
  'teamwork.equipment.cancelForm.title': 'Hủy phiếu mượn [{number}]?',
  'teamwork.equipment.cancelForm.body':
    'Thiết bị sẽ trở lại trạng thái Sẵn sàng. Chỉ hủy được khi chưa trả và chưa ghi chi phí.',
  'teamwork.equipment.cancelForm.reasonLabel': 'Lý do hủy (tùy chọn)',
  'teamwork.equipment.cancelForm.reasonPlaceholder': 'Ví dụ: Nhập nhầm mã thiết bị...',
  'teamwork.equipment.cancelForm.confirm': 'Xác nhận hủy phiếu',

  // Catalog Tab & Asset Form
  'teamwork.equipment.catalog.heading': 'Danh mục thiết bị công ty ({count})',
  'teamwork.equipment.catalog.emptyTitle': 'Chưa có thiết bị nào trong danh mục',
  'teamwork.equipment.catalog.emptyBody':
    'Quản trị viên thêm máy móc và dụng cụ dùng chung để các dự án theo dõi mượn trả tập trung.',
  'teamwork.equipment.catalog.emptyFilter': 'Không có thiết bị nào khớp bộ lọc hiện tại.',
  'teamwork.equipment.catalog.adminOnlyHint':
    'Danh mục dùng chung toàn công ty. Chỉ chủ sở hữu hoặc quản trị viên được thêm, sửa, xóa thiết bị.',
  'teamwork.equipment.catalog.serialMeta': 'Số sê-ri: {serial}',
  'teamwork.equipment.catalog.vendorMeta': 'Nhà cung cấp: {vendor}',
  'teamwork.equipment.catalog.activeCheckoutMeta': 'Đang mượn tại {project} ({number})',
  'teamwork.equipment.catalog.selectA11y': 'Mở chi tiết thiết bị {code} {name}',
  'teamwork.equipment.catalog.detailHeading': 'Chi tiết thiết bị',
  'teamwork.equipment.catalog.backToList': 'Danh mục thiết bị',
  'teamwork.equipment.catalog.notesLabel': 'Ghi chú thiết bị',
  'teamwork.equipment.catalog.recentCheckoutsHeading': 'Lịch sử mượn gần đây ({count})',
  'teamwork.equipment.catalog.recentCheckoutsEmpty': 'Thiết bị chưa có lịch sử mượn nào.',
  'teamwork.equipment.catalog.deleteLockedHint':
    'Không thể xóa thiết bị đang được mượn hoặc đã phát sinh lịch sử mượn.',
  'teamwork.equipment.catalog.deleteTitle': 'Xóa thiết bị khỏi danh mục?',
  'teamwork.equipment.catalog.deleteBody':
    'Xóa thiết bị "{name}" khỏi kho công ty? Thao tác này không thể hoàn tác.',
  'teamwork.equipment.catalog.deleteConfirm': 'Xác nhận xóa',
  'teamwork.equipment.assetForm.createTitle': 'Thêm thiết bị vào danh mục',
  'teamwork.equipment.assetForm.editTitle': 'Sửa thông tin thiết bị',
  'teamwork.equipment.assetForm.codeLabel': 'Mã thiết bị (tùy chọn, tự sinh nếu trống)',
  'teamwork.equipment.assetForm.codePlaceholder': 'Ví dụ: MC-001',
  'teamwork.equipment.assetForm.nameLabel': 'Tên thiết bị (bắt buộc)',
  'teamwork.equipment.assetForm.namePlaceholder': 'Ví dụ: Máy cắt bê tông Bosch 1800W',
  'teamwork.equipment.assetForm.categoryLabel': 'Nhóm thiết bị',
  'teamwork.equipment.assetForm.ownershipLabel': 'Hình thức sở hữu',
  'teamwork.equipment.assetForm.statusLabel': 'Trạng thái',
  'teamwork.equipment.assetForm.statusCheckedOutHint':
    'Thiết bị đang có phiếu mượn nên không đổi trực tiếp trạng thái tại đây.',
  'teamwork.equipment.assetForm.rateLabel': 'Giá thuê mỗi ngày (tùy chọn)',
  'teamwork.equipment.assetForm.currencyLabel': 'Tiền tệ',
  'teamwork.equipment.assetForm.serialLabel': 'Số sê-ri / biển số (tùy chọn)',
  'teamwork.equipment.assetForm.vendorLabel': 'Đơn vị cho thuê / hãng (tùy chọn)',
  'teamwork.equipment.assetForm.notesLabel': 'Ghi chú kỹ thuật (tùy chọn)',

  // Condition Photos
  'teamwork.equipment.photos.heading': 'Ảnh tình trạng thiết bị ({count}/{max})',
  'teamwork.equipment.photos.empty': 'Chưa có ảnh tình trạng nào cho phiếu mượn này.',
  'teamwork.equipment.photos.kind.checkout': 'Lúc giao',
  'teamwork.equipment.photos.kind.return': 'Lúc trả',
  'teamwork.equipment.photos.kind.damage': 'Hư hỏng',
  'teamwork.equipment.photos.kindLabel': 'Loại ảnh',
  'teamwork.equipment.photos.captionLabel': 'Chú thích ảnh (tùy chọn)',
  'teamwork.equipment.photos.captionPlaceholder': 'Ví dụ: Tem bảo hành nguyên vẹn, đủ 2 pin',
  'teamwork.equipment.photos.cameraBtn': 'Chụp ảnh',
  'teamwork.equipment.photos.libraryBtn': 'Chọn từ thư viện',
  'teamwork.equipment.photos.uploading': 'Đang xử lý ảnh...',
  'teamwork.equipment.photos.loadingPreview': 'Đang tải ảnh...',
  'teamwork.equipment.photos.loadPreviewBtn': 'Tải ảnh xem trước',
  'teamwork.equipment.photos.previewFailed': 'Không tải được ảnh xem trước.',
  'teamwork.equipment.photos.retryPreview': 'Tải lại ảnh',
  'teamwork.equipment.photos.openFullscreenA11y': 'Xem toàn màn hình ảnh {name}',
  'teamwork.equipment.photos.closeFullscreen': 'Đóng ảnh',
  'teamwork.equipment.photos.deleteBtn': 'Xóa ảnh',
  'teamwork.equipment.photos.deleteTitle': 'Xóa ảnh tình trạng?',
  'teamwork.equipment.photos.deleteBody': 'Xóa ảnh "{name}" khỏi phiếu mượn này?',
  'teamwork.equipment.photos.deleteConfirm': 'Xóa ảnh',
  'teamwork.equipment.photos.uploaded': 'Đã tải ảnh tình trạng thiết bị lên máy chủ.',
  'teamwork.equipment.photos.queued': 'Đã đưa ảnh vào hàng đợi ngoại tuyến để tải khi có mạng.',
  'teamwork.equipment.photos.partialQueueFailed':
    'Đã lưu phiếu [{number}], nhưng không xếp hàng được {failed} ảnh. Mở chi tiết để tải lại.',
  'teamwork.equipment.photos.deleted': 'Đã xóa ảnh tình trạng thiết bị.',
  'teamwork.equipment.photos.permissionDenied':
    'Chưa có quyền máy ảnh hoặc thư viện ảnh. Hãy bật quyền trong Cài đặt điện thoại.',
  'teamwork.equipment.photos.mediaUnavailable':
    'Thiết bị chưa hỗ trợ máy ảnh hoặc thư viện ảnh trong bản dựng này.',
  'teamwork.equipment.photos.limitReached': 'Phiếu mượn đã đạt giới hạn tối đa {max} ảnh.',
  'teamwork.equipment.photos.errorEmpty': 'Tệp ảnh trống, vui lòng chọn ảnh hợp lệ.',
  'teamwork.equipment.photos.errorTooLarge': 'Ảnh vượt quá giới hạn 10 MB của máy chủ.',
  'teamwork.equipment.photos.errorUnsupported': 'Chỉ hỗ trợ ảnh JPEG, PNG hoặc WebP.',
  'teamwork.equipment.photos.errorInvalidSource': 'Không đọc được tệp ảnh trên thiết bị.',

  // Offline Field Queue
  'teamwork.equipment.queue.heading': 'Hàng đợi thiết bị ngoại tuyến ({count})',
  'teamwork.equipment.queue.badge': '{count} chờ đồng bộ',
  'teamwork.equipment.queue.subtitle':
    'Lưu an toàn trên thiết bị kèm khóa chống trùng cố định để đồng bộ không tạo bản trùng.',
  'teamwork.equipment.queue.syncNow': 'Đồng bộ ngay ({count})',
  'teamwork.equipment.queue.syncing': 'Đang đồng bộ...',
  'teamwork.equipment.queue.status.pending': 'Chờ đồng bộ',
  'teamwork.equipment.queue.status.syncing': 'Đang gửi',
  'teamwork.equipment.queue.status.failed': 'Cần kiểm tra',
  'teamwork.equipment.queue.checkoutItemTitle': 'Mượn: {asset}',
  'teamwork.equipment.queue.returnItemTitle': 'Trả [{number}]: {asset}',
  'teamwork.equipment.queue.photoItemTitle': 'Ảnh [{kind}] {name}',
  'teamwork.equipment.queue.editBtn': 'Sửa bản nháp',
  'teamwork.equipment.queue.discardBtn': 'Hủy bản lưu',
  'teamwork.equipment.queue.discardTitle': 'Xóa mục khỏi hàng đợi ngoại tuyến?',
  'teamwork.equipment.queue.discardBody':
    'Xóa mục "{name}" chưa đồng bộ khỏi thiết bị? Thao tác này không thể hoàn tác.',
  'teamwork.equipment.queue.discardConfirm': 'Xóa khỏi hàng đợi',
  'teamwork.equipment.queue.outcomeUnknownHint':
    'Lần gửi trước mất mạng chưa rõ kết quả máy chủ. Hãy bấm Đồng bộ trước để tránh tạo trùng.',
  'teamwork.equipment.queue.idempotencyExpiredHint':
    'Bản lưu đã quá hạn khóa chống trùng an toàn 6 ngày. Hãy kiểm tra máy chủ rồi xóa hoặc tạo lại.',
  'teamwork.equipment.queue.savedOffline':
    'Đã lưu vào hàng đợi ngoại tuyến. Hệ thống sẽ đồng bộ khi có mạng mà không tạo trùng.',
  'teamwork.equipment.queue.networkFallbackSaved':
    'Mất mạng khi gửi máy chủ. Đã lưu vào hàng đợi ngoại tuyến với cùng khóa chống trùng.',
  'teamwork.equipment.queue.draftUpdated': 'Đã cập nhật phiếu mượn trong hàng đợi ngoại tuyến.',
  'teamwork.equipment.queue.draftAlreadySyncing':
    'Bản nháp đang đồng bộ hoặc đã gửi lên máy chủ. Hãy đóng cửa sổ và kiểm tra danh sách.',
  'teamwork.equipment.queue.draftDiscarded': 'Đã xóa mục khỏi hàng đợi ngoại tuyến.',
  'teamwork.equipment.queue.syncDone': 'Đã đồng bộ {synced} mục thiết bị lên máy chủ.',
  'teamwork.equipment.queue.syncPartial':
    'Đã đồng bộ {synced} mục, còn {remaining} mục chờ thử lại hoặc cần kiểm tra.',
  'teamwork.equipment.queue.syncStillOffline':
    'Vẫn chưa kết nối được máy chủ. Dữ liệu được giữ nguyên trong hàng đợi ngoại tuyến.',
  'teamwork.equipment.queue.queueFull':
    'Hàng đợi ngoại tuyến đã đầy (tối đa {max} mục). Hãy đồng bộ hoặc xóa bớt trước.',
  'teamwork.equipment.queue.duplicateReturn':
    'Phiếu mượn này đã có yêu cầu trả đang chờ đồng bộ trong hàng đợi.',
  'teamwork.equipment.queue.tooLarge':
    'Dữ liệu hàng đợi vượt giới hạn lưu trữ an toàn trên máy. Hãy rút gọn ghi chú hoặc đồng bộ bớt.',
  'teamwork.equipment.queue.disconnectWarning':
    'Còn {count} phiếu mượn, trả thiết bị hoặc ảnh chưa đồng bộ. Ngắt kết nối sẽ xóa các mục này.',
  'teamwork.equipment.queue.attemptsMeta': 'Đã thử {attempts} lần',

  // Feedbacks & Errors
  'teamwork.equipment.feedback.checkoutCreated': 'Đã tạo phiếu mượn [{number}].',
  'teamwork.equipment.feedback.checkoutUpdated': 'Đã cập nhật phiếu mượn [{number}].',
  'teamwork.equipment.feedback.checkoutReturned': 'Đã ghi nhận trả phiếu [{number}].',
  'teamwork.equipment.feedback.checkoutReturnedWithExpense':
    'Đã trả phiếu [{number}] và ghi nhận chi phí thuê vào dự án.',
  'teamwork.equipment.feedback.checkoutCancelled': 'Đã hủy phiếu mượn [{number}].',
  'teamwork.equipment.feedback.assetCreated': 'Đã thêm thiết bị [{code}].',
  'teamwork.equipment.feedback.assetUpdated': 'Đã cập nhật thiết bị [{code}].',
  'teamwork.equipment.feedback.assetDeleted': 'Đã xóa thiết bị khỏi danh mục.',
  'teamwork.equipment.error.generic': 'Chưa tải hoặc cập nhật được dữ liệu. Hãy thử lại.',
  'teamwork.equipment.error.staleCheckout':
    'Phiếu mượn vừa thay đổi ở nơi khác. Hãy bấm "Tải bản mới nhất" rồi kiểm tra lại.',
  'teamwork.equipment.error.staleAsset':
    'Thiết bị vừa thay đổi ở nơi khác. Hãy bấm "Tải bản mới nhất" rồi kiểm tra lại.',
  'teamwork.equipment.error.assetCodeExists': 'Mã thiết bị này đã tồn tại trong công ty.',
  'teamwork.equipment.error.assetCheckedOut': 'Thiết bị đang được mượn ở một phiếu chưa đóng.',
  'teamwork.equipment.error.assetNotAvailable': 'Thiết bị hiện không ở trạng thái Sẵn sàng.',
  'teamwork.equipment.error.assetHasCheckouts': 'Không thể xóa thiết bị đã có lịch sử mượn.',
  'teamwork.equipment.error.checkoutNumberExists': 'Mã phiếu mượn này đã tồn tại trong dự án.',
  'teamwork.equipment.error.checkoutLocked': 'Phiếu mượn đã đóng hoặc hủy nên không thể sửa.',
  'teamwork.equipment.error.expenseCurrencyMismatch':
    'Tiền tệ phiếu mượn không khớp tiền tệ dự án nên không thể ghi chi phí.',
  'teamwork.equipment.error.expenseZeroTotal': 'Tổng chi phí thuê bằng 0 nên không thể ghi chi phí.',
  'teamwork.equipment.error.returnBeforeCheckout': 'Thời điểm trả không thể sớm hơn lúc mượn.',
  'teamwork.equipment.error.assetRequired': 'Vui lòng chọn thiết bị cần mượn.',
  'teamwork.equipment.error.assetNameRequired': 'Vui lòng nhập tên thiết bị.',
  'teamwork.equipment.error.codeInvalid':
    'Mã chỉ gồm chữ, số, dấu chấm, gạch dưới hoặc gạch ngang và bắt đầu bằng chữ hoặc số.',
  'teamwork.equipment.error.dateInvalid': 'Ngày phải theo định dạng YYYY-MM-DD hợp lệ.',
  'teamwork.equipment.error.rateInvalid': 'Giá thuê phải là số không âm hợp lệ (tối đa 2 số lẻ).',
  'teamwork.equipment.error.rentalDaysInvalid': 'Số ngày thuê phải là số nguyên từ 0 đến 36500.',
  'teamwork.equipment.error.restricted': 'Bạn không có quyền thực hiện thao tác này.',

  // Click-Only @Vy Equipment Advisor
  'teamwork.equipment.vy.heading': 'Rà soát thiết bị & chi phí thuê cùng {gm}',
  'teamwork.equipment.vy.subtitle':
    'Chỉ chạy khi bạn bấm nút. Kiểm tra quá hạn trả, tiền thuê chờ, thiếu ảnh và thiết bị hư hỏng.',
  'teamwork.equipment.vy.scopeAll': 'Toàn dự án',
  'teamwork.equipment.vy.scopeSelectedCheckout': 'Phiếu đang xem',
  'teamwork.equipment.vy.scopeSelectedAsset': 'Thiết bị đang xem',
  'teamwork.equipment.vy.runBtn': 'Rà soát thiết bị với {gm}',
  'teamwork.equipment.vy.refreshBtn': 'Chạy rà soát lại với {gm}',
  'teamwork.equipment.vy.running': 'Đang rà soát sổ mượn và chi phí thuê...',
  'teamwork.equipment.vy.idleHint':
    'Chưa chạy rà soát. Bấm nút phía trên để {gm} phân tích (không tự chạy khi mở hay đổi lọc).',
  'teamwork.equipment.vy.badgeAi': 'AI ({gm})',
  'teamwork.equipment.vy.badgeDeterministic': 'Kiểm tra quy tắc',
  'teamwork.equipment.vy.verdict.healthy': 'Ổn định',
  'teamwork.equipment.vy.verdict.attention': 'Cần theo dõi',
  'teamwork.equipment.vy.verdict.critical': 'Cần xử lý gấp',
  'teamwork.equipment.vy.humanApprovalNotice':
    'Kết quả {gm} chỉ để tham khảo và cần người duyệt. Không bao giờ tự trả/hủy phiếu hay ghi chi phí.',
  'teamwork.equipment.vy.rentalRedactedNotice':
    'Chi phí thuê tích lũy được ẩn vì bạn không phải quản lý dự án.',
  'teamwork.equipment.vy.aiState.ai_off': 'AI đang tắt. Hiển thị kết quả kiểm tra quy tắc.',
  'teamwork.equipment.vy.aiState.ai_paused': 'AI tạm dừng. Hiển thị kết quả kiểm tra quy tắc.',
  'teamwork.equipment.vy.aiState.budget_exhausted':
    'Hết ngân sách AI. Hiển thị kết quả kiểm tra quy tắc.',
  'teamwork.equipment.vy.aiState.provider_unavailable':
    'AI tạm không khả dụng. Hiển thị kết quả kiểm tra quy tắc.',
  'teamwork.equipment.vy.aiState.provider_refused':
    'AI từ chối yêu cầu. Hiển thị kết quả kiểm tra quy tắc.',
  'teamwork.equipment.vy.aiState.busy': 'Hệ thống AI đang bận. Hiển thị kết quả kiểm tra quy tắc.',
  'teamwork.equipment.vy.statsActiveOverdue':
    'Đang mượn: {active} · Quá hạn: {overdue} · Thiếu ảnh: {missingPhotos}',
  'teamwork.equipment.vy.statsRentalBurn': 'Tiền thuê tích lũy: {value}',
  'teamwork.equipment.vy.statsRentalBurnZero': '0',
  'teamwork.equipment.vy.statsRentalBurnRestricted': 'Chỉ quản lý xem được',
  'teamwork.equipment.vy.statsExtra':
    'Hư/mất: {damaged} · Chưa ghi chi phí: {unrecorded} · Bảo trì dài: {maintenance}',
  'teamwork.equipment.vy.highlightsHeading': 'Điểm chính cần lưu ý',
  'teamwork.equipment.vy.findingsHeading': 'Phát hiện rủi ro ({count})',
  'teamwork.equipment.vy.findingsEmpty': 'Không phát hiện rủi ro nào trong phạm vi đã quét.',
  'teamwork.equipment.vy.severity.critical': 'Nghiêm trọng',
  'teamwork.equipment.vy.severity.warn': 'Cảnh báo',
  'teamwork.equipment.vy.severity.info': 'Thông tin',
  'teamwork.equipment.vy.priority.high': 'Ưu tiên cao',
  'teamwork.equipment.vy.priority.medium': 'Ưu tiên vừa',
  'teamwork.equipment.vy.priority.low': 'Ưu tiên thấp',
  'teamwork.equipment.vy.kind.create_followup_task': 'Tạo việc theo dõi',
  'teamwork.equipment.vy.kind.create_equipment_audit_note': 'Tạo ghi chú kiểm kê',
  'teamwork.equipment.vy.category.overdue_checkout': 'Quá hạn trả',
  'teamwork.equipment.vy.category.idle_rental_burn': 'Thuê lâu phát sinh phí',
  'teamwork.equipment.vy.category.missing_return_photo': 'Thiếu ảnh kiểm tra',
  'teamwork.equipment.vy.category.damaged_or_lost_followup': 'Theo dõi hư hỏng / mất',
  'teamwork.equipment.vy.category.maintenance_backlog': 'Tồn đọng bảo trì',
  'teamwork.equipment.vy.category.unrecorded_rental_expense': 'Chưa ghi chi phí thuê',
  'teamwork.equipment.vy.checklistHeading': 'Danh mục kiểm kê thiết bị (bản nháp)',
  'teamwork.equipment.vy.copyChecklistBtn': 'Sao chép danh mục kiểm kê',
  'teamwork.equipment.vy.copiedChecklistToast': 'Đã sao chép danh mục kiểm kê vào bộ nhớ tạm.',
  'teamwork.equipment.vy.copyChecklistFailed': 'Không sao chép được nội dung. Hãy thử lại.',
  'teamwork.equipment.vy.checklistNoAutoSend':
    'Bản nháp chỉ để sao chép kiểm tra, ứng dụng không bao giờ tự gửi ra ngoài.',
  'teamwork.equipment.vy.proposalsHeading': 'Đề xuất hành động ({count})',
  'teamwork.equipment.vy.proposalsEmpty': 'Không có đề xuất hành động mới.',
  'teamwork.equipment.vy.memberReadOnlyHint':
    'Chỉ quản lý dự án mới có quyền áp dụng đề xuất từ {gm}.',
  'teamwork.equipment.vy.archivedApplyDisabled':
    'Dự án đã lưu trữ hoặc mẫu nên không thể áp dụng đề xuất mới.',
  'teamwork.equipment.vy.proposalPreviewHeading': 'Nội dung sẽ lưu khi xác nhận',
  'teamwork.equipment.vy.proposalFieldTitle': 'Tiêu đề: {value}',
  'teamwork.equipment.vy.proposalFieldPriority': 'Ưu tiên: {value}',
  'teamwork.equipment.vy.proposalFieldTarget': 'Đối tượng: {value}',
  'teamwork.equipment.vy.proposalFieldDescription': 'Mô tả: {value}',
  'teamwork.equipment.vy.applyTaskBtn': 'Duyệt & tạo việc theo dõi',
  'teamwork.equipment.vy.applyNoteBtn': 'Duyệt & tạo ghi chú kiểm kê',
  'teamwork.equipment.vy.proposalAppliedTaskBadge': 'Đã tạo việc theo dõi',
  'teamwork.equipment.vy.proposalAppliedNoteBadge': 'Đã tạo ghi chú kiểm kê',
  'teamwork.equipment.vy.applyConfirmTitle': 'Xác nhận áp dụng đề xuất từ {gm}?',
  'teamwork.equipment.vy.applyConfirmBody':
    'Loại: {kind}\nTiêu đề: {title}\nƯu tiên: {priority}\nMô tả: {description}\n\nKhông tự trả/hủy phiếu hay ghi chi phí.',
  'teamwork.equipment.vy.applyConfirmProceed': 'Xác nhận tạo',
  'teamwork.equipment.vy.proposalAppliedTaskFeedback':
    'Đã tạo công việc theo dõi từ đề xuất của {gm}.',
  'teamwork.equipment.vy.proposalAppliedNoteFeedback':
    'Đã tạo ghi chú kiểm kê thiết bị từ đề xuất của {gm}.',
} as const;

const en: Record<keyof typeof vi, string> = {
  // Entry & Sheet Header
  'teamwork.equipment.trigger': 'Equipment & Tools',
  'teamwork.equipment.triggerA11y': 'Open equipment and tool check-out log for project {name}',
  'teamwork.equipment.title': 'Equipment & Tools',
  'teamwork.equipment.back': 'Back to project',
  'teamwork.equipment.refresh': 'Refresh',
  'teamwork.equipment.loading': 'Loading equipment check-outs and catalog...',
  'teamwork.equipment.loadingDetail': 'Loading details...',
  'teamwork.equipment.loadMoreCheckouts': 'Load more check-outs',
  'teamwork.equipment.loadMoreAssets': 'Load more assets',
  'teamwork.equipment.loadingMore': 'Loading more...',
  'teamwork.equipment.tab.checkouts': 'Check-Outs ({count})',
  'teamwork.equipment.tab.catalog': 'Catalog ({count})',
  'teamwork.equipment.viewerBanner':
    'Read-only viewer mode. You can view check-outs, but cannot edit, view rental costs, or run {gm}.',
  'teamwork.equipment.memberBanner':
    'Project member mode. Rental amounts are hidden; you can browse logs and run {gm}, while managers log changes.',
  'teamwork.equipment.archivedBanner':
    'Archived project. Returning or cancelling active check-outs stays allowed to release tools, with expense handoff off.',
  'teamwork.equipment.templateBanner':
    'This is a template project. Equipment check-outs and expense recording are locked.',
  'teamwork.equipment.offlineBanner':
    'Offline mode. You can queue check-outs, returns, and condition photos locally for safe sync when online.',
  'teamwork.equipment.offlineBannerReadOnly':
    'Offline or read-only mode. Server data will refresh once you reconnect.',
  'teamwork.equipment.offlineWriteBlocked':
    'A live server connection is required for this action or to run {gm}.',
  'teamwork.equipment.retryConnection': 'Retry connection',

  // KPI Summary Strip
  'teamwork.equipment.kpi.heading': 'Equipment & check-out overview',
  'teamwork.equipment.kpi.active': 'Active: {count}',
  'teamwork.equipment.kpi.overdue': 'Overdue: {count}',
  'teamwork.equipment.kpi.returned': 'Returned: {count}',
  'teamwork.equipment.kpi.lostDamaged': 'Lost/Damaged: {count}',
  'teamwork.equipment.kpi.assetsSummary':
    'Org pool: {total} ({available} available · {checkedOut} checked out · {maintenance} maintenance)',
  'teamwork.equipment.kpi.rentalSpend': 'Accrued rental spend: {value}',
  'teamwork.equipment.kpi.rentalSpendZero': 'No rental spend recorded yet',
  'teamwork.equipment.kpi.rentalRedacted': 'Rental amounts are visible to project managers only.',

  // Filters & Search
  'teamwork.equipment.filter.all': 'All',
  'teamwork.equipment.filter.overdueOnly': 'Overdue only',
  'teamwork.equipment.searchCheckoutsPlaceholder': 'Search checkout #, asset, custodian...',
  'teamwork.equipment.searchCheckoutsA11y': 'Search project equipment check-outs',
  'teamwork.equipment.searchAssetsPlaceholder': 'Search asset code, name, serial...',
  'teamwork.equipment.searchAssetsA11y': 'Search organization equipment catalog',
  'teamwork.equipment.searchClear': 'Clear',

  // Enums: Categories, Ownership, Asset Status, Checkout Status, Conditions
  'teamwork.equipment.category.machinery': 'Machinery',
  'teamwork.equipment.category.power_tool': 'Power tool',
  'teamwork.equipment.category.measuring': 'Measuring gear',
  'teamwork.equipment.category.vehicle': 'Vehicle',
  'teamwork.equipment.category.scaffolding': 'Scaffolding / Formwork',
  'teamwork.equipment.category.av_event': 'AV / Event',
  'teamwork.equipment.category.other': 'Other',
  'teamwork.equipment.ownership.owned': 'Company owned',
  'teamwork.equipment.ownership.rented': 'Rented',
  'teamwork.equipment.assetStatus.available': 'Available',
  'teamwork.equipment.assetStatus.checked_out': 'Checked out',
  'teamwork.equipment.assetStatus.maintenance': 'Maintenance',
  'teamwork.equipment.assetStatus.retired': 'Retired',
  'teamwork.equipment.checkoutStatus.checked_out': 'Checked out',
  'teamwork.equipment.checkoutStatus.returned': 'Returned',
  'teamwork.equipment.checkoutStatus.lost_damaged': 'Lost / Damaged',
  'teamwork.equipment.checkoutStatus.cancelled': 'Cancelled',
  'teamwork.equipment.condition.good': 'Good',
  'teamwork.equipment.condition.fair': 'Fair',
  'teamwork.equipment.condition.damaged': 'Damaged',
  'teamwork.equipment.outcome.returned': 'Return asset',
  'teamwork.equipment.outcome.lost_damaged': 'Report lost / damaged',

  // Check-Outs List & Detail
  'teamwork.equipment.checkouts.heading': 'Equipment check-outs ({count})',
  'teamwork.equipment.checkouts.emptyTitle': 'No equipment check-outs yet',
  'teamwork.equipment.checkouts.emptyBody':
    'Track shared machinery and tool check-outs with custodian, expected return date, and condition photos.',
  'teamwork.equipment.checkouts.emptyFilter': 'No check-outs match the current filters.',
  'teamwork.equipment.checkouts.overdueBadge': 'Overdue',
  'teamwork.equipment.checkouts.expenseRecordedBadge': 'Expense recorded',
  'teamwork.equipment.checkouts.custodianMeta': 'Custodian: {name}',
  'teamwork.equipment.checkouts.checkedOutMeta': 'Checked out: {time}',
  'teamwork.equipment.checkouts.expectedReturnMeta': 'Expected return: {date}',
  'teamwork.equipment.checkouts.returnedAtMeta': 'Returned: {time}',
  'teamwork.equipment.checkouts.rateMeta': 'Daily rate: {rate}',
  'teamwork.equipment.checkouts.rentalMeta': '{days}d · Rental total: {total}',
  'teamwork.equipment.checkouts.rentalDaysOnly': 'Rental duration: {days}d',
  'teamwork.equipment.checkouts.photosMeta': '{count} photos',
  'teamwork.equipment.checkouts.selectA11y': 'Open check-out {number} {name}',
  'teamwork.equipment.checkouts.detailHeading': 'Check-out details',
  'teamwork.equipment.checkouts.backToList': 'All check-outs',
  'teamwork.equipment.checkouts.checkoutConditionLabel': 'Hand-off condition: {value}',
  'teamwork.equipment.checkouts.returnConditionLabel': 'Return condition: {value}',
  'teamwork.equipment.checkouts.checkoutNoteLabel': 'Check-out note',
  'teamwork.equipment.checkouts.returnNoteLabel': 'Return / damage note',

  // Actions & Check-Out Forms
  'teamwork.equipment.action.newCheckout': 'New check-out',
  'teamwork.equipment.action.editCheckout': 'Edit check-out',
  'teamwork.equipment.action.returnCheckout': 'Return / Report issue',
  'teamwork.equipment.action.cancelCheckout': 'Cancel check-out',
  'teamwork.equipment.action.newAsset': 'Add equipment',
  'teamwork.equipment.action.editAsset': 'Edit equipment',
  'teamwork.equipment.action.deleteAsset': 'Delete equipment',
  'teamwork.equipment.action.checkoutAsset': 'Check out this asset',
  'teamwork.equipment.action.reloadLatest': 'Reload latest',
  'teamwork.equipment.action.cancel': 'Cancel',
  'teamwork.equipment.action.save': 'Save changes',
  'teamwork.equipment.action.createOnline': 'Save to server',
  'teamwork.equipment.action.saveOffline': 'Save to offline queue',

  'teamwork.equipment.checkoutForm.createTitle': 'Log equipment check-out',
  'teamwork.equipment.checkoutForm.editTitle': 'Edit equipment check-out',
  'teamwork.equipment.checkoutForm.editQueuedTitle': 'Edit queued offline check-out',
  'teamwork.equipment.checkoutForm.assetLabel': 'Select available asset (required)',
  'teamwork.equipment.checkoutForm.noAvailableAssets':
    'No available equipment assets in the organization catalog.',
  'teamwork.equipment.checkoutForm.numberLabel': 'Check-out # (optional, auto if empty)',
  'teamwork.equipment.checkoutForm.numberPlaceholder': 'Example: EQ-2026-001',
  'teamwork.equipment.checkoutForm.memberLabel': 'Assigned member (optional)',
  'teamwork.equipment.checkoutForm.noMember': 'Enter name manually',
  'teamwork.equipment.checkoutForm.custodianLabel': 'Custodian name',
  'teamwork.equipment.checkoutForm.custodianPlaceholder': 'Example: Site Lead - Electrical',
  'teamwork.equipment.checkoutForm.expectedReturnLabel': 'Expected return date (YYYY-MM-DD)',
  'teamwork.equipment.checkoutForm.conditionLabel': 'Condition at check-out',
  'teamwork.equipment.checkoutForm.rateLabel': 'Daily rental rate (optional)',
  'teamwork.equipment.checkoutForm.currencyLabel': 'Currency',
  'teamwork.equipment.checkoutForm.noteLabel': 'Hand-off note (optional)',
  'teamwork.equipment.checkoutForm.notePlaceholder': 'Accessories included, site location...',
  'teamwork.equipment.checkoutForm.draftPhotosHeading': 'Queued condition photos ({count})',
  'teamwork.equipment.checkoutForm.draftPhotosHint':
    'Photos will upload automatically right after the check-out syncs.',
  'teamwork.equipment.checkoutForm.removeDraftPhoto': 'Remove photo',

  // Return / Lost-Damaged Modal
  'teamwork.equipment.returnForm.title': 'Return / Report lost or damaged',
  'teamwork.equipment.returnForm.outcomeLabel': 'Return outcome',
  'teamwork.equipment.returnForm.conditionLabel': 'Condition on return',
  'teamwork.equipment.returnForm.rentalDaysLabel': 'Rental days (integer >= 0)',
  'teamwork.equipment.returnForm.rentalPreview': 'Estimated rental total: {amount}',
  'teamwork.equipment.returnForm.nextStatusLabel': 'Post-return asset status',
  'teamwork.equipment.returnForm.adminStatusHint':
    'Only org admins can retire assets or mark damaged/lost items available.',
  'teamwork.equipment.returnForm.noteLabel': 'Return note (optional)',
  'teamwork.equipment.returnForm.notePlaceholder': 'Actual condition, repair needed...',
  'teamwork.equipment.returnForm.recordExpenseLabel':
    'Record rental total as Project Expense (opt-in only)',
  'teamwork.equipment.returnForm.expenseBillableLabel': 'Mark project expense as billable',
  'teamwork.equipment.returnForm.expenseDisabledArchived':
    'Archived projects cannot record new rental expenses.',
  'teamwork.equipment.returnForm.expenseDisabledTemplate':
    'Template projects cannot record rental expenses.',
  'teamwork.equipment.returnForm.expenseDisabledCurrency':
    'Checkout currency ({checkout}) differs from project currency ({project}).',
  'teamwork.equipment.returnForm.expenseDisabledZero':
    'Rental total is 0, so no expense line is needed.',
  'teamwork.equipment.returnForm.confirmOnline': 'Confirm return',
  'teamwork.equipment.returnForm.confirmOffline': 'Queue return offline',

  // Cancel Check-Out Modal
  'teamwork.equipment.cancelForm.title': 'Cancel check-out [{number}]?',
  'teamwork.equipment.cancelForm.body':
    'The asset returns to Available. Only open check-outs with no recorded expense can be cancelled.',
  'teamwork.equipment.cancelForm.reasonLabel': 'Cancel reason (optional)',
  'teamwork.equipment.cancelForm.reasonPlaceholder': 'Example: Logged wrong asset code...',
  'teamwork.equipment.cancelForm.confirm': 'Confirm cancel',

  // Catalog Tab & Asset Form
  'teamwork.equipment.catalog.heading': 'Organization equipment catalog ({count})',
  'teamwork.equipment.catalog.emptyTitle': 'No equipment assets yet',
  'teamwork.equipment.catalog.emptyBody':
    'Admins add shared machinery and tools here so all projects can track check-outs.',
  'teamwork.equipment.catalog.emptyFilter': 'No equipment matches the current filters.',
  'teamwork.equipment.catalog.adminOnlyHint':
    'Shared org-wide catalog. Only owners or admins can add, edit, or delete assets.',
  'teamwork.equipment.catalog.serialMeta': 'Serial: {serial}',
  'teamwork.equipment.catalog.vendorMeta': 'Vendor: {vendor}',
  'teamwork.equipment.catalog.activeCheckoutMeta': 'Checked out at {project} ({number})',
  'teamwork.equipment.catalog.selectA11y': 'Open equipment {code} {name}',
  'teamwork.equipment.catalog.detailHeading': 'Equipment details',
  'teamwork.equipment.catalog.backToList': 'All equipment',
  'teamwork.equipment.catalog.notesLabel': 'Equipment notes',
  'teamwork.equipment.catalog.recentCheckoutsHeading': 'Recent check-outs ({count})',
  'teamwork.equipment.catalog.recentCheckoutsEmpty': 'No check-out history yet.',
  'teamwork.equipment.catalog.deleteLockedHint':
    'Cannot delete an asset that is currently checked out or has check-out history.',
  'teamwork.equipment.catalog.deleteTitle': 'Delete equipment asset?',
  'teamwork.equipment.catalog.deleteBody':
    'Delete "{name}" from the organization catalog? This cannot be undone.',
  'teamwork.equipment.catalog.deleteConfirm': 'Delete asset',
  'teamwork.equipment.assetForm.createTitle': 'Add equipment asset',
  'teamwork.equipment.assetForm.editTitle': 'Edit equipment asset',
  'teamwork.equipment.assetForm.codeLabel': 'Asset code (optional, auto if empty)',
  'teamwork.equipment.assetForm.codePlaceholder': 'Example: EQ-001',
  'teamwork.equipment.assetForm.nameLabel': 'Equipment name (required)',
  'teamwork.equipment.assetForm.namePlaceholder': 'Example: Bosch 1800W Concrete Cutter',
  'teamwork.equipment.assetForm.categoryLabel': 'Category',
  'teamwork.equipment.assetForm.ownershipLabel': 'Ownership',
  'teamwork.equipment.assetForm.statusLabel': 'Status',
  'teamwork.equipment.assetForm.statusCheckedOutHint':
    'Status is locked while the asset is checked out.',
  'teamwork.equipment.assetForm.rateLabel': 'Daily rental rate (optional)',
  'teamwork.equipment.assetForm.currencyLabel': 'Currency',
  'teamwork.equipment.assetForm.serialLabel': 'Serial / plate # (optional)',
  'teamwork.equipment.assetForm.vendorLabel': 'Rental vendor / brand (optional)',
  'teamwork.equipment.assetForm.notesLabel': 'Technical notes (optional)',

  // Condition Photos
  'teamwork.equipment.photos.heading': 'Condition photos ({count}/{max})',
  'teamwork.equipment.photos.empty': 'No condition photos attached to this check-out yet.',
  'teamwork.equipment.photos.kind.checkout': 'Check-out',
  'teamwork.equipment.photos.kind.return': 'Return',
  'teamwork.equipment.photos.kind.damage': 'Damage',
  'teamwork.equipment.photos.kindLabel': 'Photo kind',
  'teamwork.equipment.photos.captionLabel': 'Photo caption (optional)',
  'teamwork.equipment.photos.captionPlaceholder': 'Example: Seal intact, 2 batteries included',
  'teamwork.equipment.photos.cameraBtn': 'Take photo',
  'teamwork.equipment.photos.libraryBtn': 'Choose from library',
  'teamwork.equipment.photos.uploading': 'Processing photo...',
  'teamwork.equipment.photos.loadingPreview': 'Loading preview...',
  'teamwork.equipment.photos.loadPreviewBtn': 'Load preview',
  'teamwork.equipment.photos.previewFailed': 'Could not load photo preview.',
  'teamwork.equipment.photos.retryPreview': 'Retry preview',
  'teamwork.equipment.photos.openFullscreenA11y': 'Open full screen photo {name}',
  'teamwork.equipment.photos.closeFullscreen': 'Close photo',
  'teamwork.equipment.photos.deleteBtn': 'Delete photo',
  'teamwork.equipment.photos.deleteTitle': 'Delete condition photo?',
  'teamwork.equipment.photos.deleteBody': 'Delete photo "{name}" from this check-out?',
  'teamwork.equipment.photos.deleteConfirm': 'Delete photo',
  'teamwork.equipment.photos.uploaded': 'Uploaded equipment condition photo.',
  'teamwork.equipment.photos.queued': 'Queued photo offline to upload once reconnected.',
  'teamwork.equipment.photos.partialQueueFailed':
    'Saved [{number}], but {failed} photo(s) could not be queued. Open details to re-upload.',
  'teamwork.equipment.photos.deleted': 'Deleted condition photo.',
  'teamwork.equipment.photos.permissionDenied':
    'Camera or photo library permission was denied. Enable it in device Settings.',
  'teamwork.equipment.photos.mediaUnavailable':
    'Camera or photo library is not available in this build.',
  'teamwork.equipment.photos.limitReached': 'This check-out reached the {max}-photo limit.',
  'teamwork.equipment.photos.errorEmpty': 'Photo file is empty. Pick a valid image.',
  'teamwork.equipment.photos.errorTooLarge': 'Photo exceeds the 10 MB server limit.',
  'teamwork.equipment.photos.errorUnsupported': 'Only JPEG, PNG, or WebP images are supported.',
  'teamwork.equipment.photos.errorInvalidSource': 'Could not read the local photo path.',

  // Offline Field Queue
  'teamwork.equipment.queue.heading': 'Offline equipment queue ({count})',
  'teamwork.equipment.queue.badge': '{count} queued',
  'teamwork.equipment.queue.subtitle':
    'Saved locally with stable idempotency keys to sync safely without duplicates.',
  'teamwork.equipment.queue.syncNow': 'Sync now ({count})',
  'teamwork.equipment.queue.syncing': 'Syncing...',
  'teamwork.equipment.queue.status.pending': 'Pending sync',
  'teamwork.equipment.queue.status.syncing': 'Syncing',
  'teamwork.equipment.queue.status.failed': 'Needs review',
  'teamwork.equipment.queue.checkoutItemTitle': 'Check-out: {asset}',
  'teamwork.equipment.queue.returnItemTitle': 'Return [{number}]: {asset}',
  'teamwork.equipment.queue.photoItemTitle': 'Photo [{kind}] {name}',
  'teamwork.equipment.queue.editBtn': 'Edit draft',
  'teamwork.equipment.queue.discardBtn': 'Discard',
  'teamwork.equipment.queue.discardTitle': 'Discard queued offline item?',
  'teamwork.equipment.queue.discardBody':
    'Remove unsynced item "{name}" from this device? This cannot be undone.',
  'teamwork.equipment.queue.discardConfirm': 'Discard item',
  'teamwork.equipment.queue.outcomeUnknownHint':
    'Previous submit lost connection before confirmation. Sync first to avoid duplicates.',
  'teamwork.equipment.queue.idempotencyExpiredHint':
    'This draft passed the 6-day idempotency safety window. Check the server first, then discard.',
  'teamwork.equipment.queue.savedOffline':
    'Saved to the offline queue. It will sync without duplicates when online.',
  'teamwork.equipment.queue.networkFallbackSaved':
    'Network dropped while submitting. Saved offline with the same idempotency key.',
  'teamwork.equipment.queue.draftUpdated': 'Updated queued offline check-out draft.',
  'teamwork.equipment.queue.draftAlreadySyncing':
    'This draft is already syncing or sent. Close this form and inspect the server list.',
  'teamwork.equipment.queue.draftDiscarded': 'Removed item from the offline queue.',
  'teamwork.equipment.queue.syncDone': 'Synced {synced} equipment item(s) to the server.',
  'teamwork.equipment.queue.syncPartial':
    'Synced {synced} item(s), {remaining} remaining for retry or review.',
  'teamwork.equipment.queue.syncStillOffline':
    'Still unable to reach the server. Queued items remain safely stored.',
  'teamwork.equipment.queue.queueFull':
    'Offline queue is full (max {max} items). Sync or discard items first.',
  'teamwork.equipment.queue.duplicateReturn':
    'A return for this check-out is already waiting in the offline queue.',
  'teamwork.equipment.queue.tooLarge':
    'Queue data exceeded secure storage limit. Shorten notes or sync queued items.',
  'teamwork.equipment.queue.disconnectWarning':
    '{count} unsynced equipment check-out/return/photo item(s) will be wiped on disconnect.',
  'teamwork.equipment.queue.attemptsMeta': '{attempts} attempt(s)',

  // Feedbacks & Errors
  'teamwork.equipment.feedback.checkoutCreated': 'Created check-out [{number}].',
  'teamwork.equipment.feedback.checkoutUpdated': 'Updated check-out [{number}].',
  'teamwork.equipment.feedback.checkoutReturned': 'Recorded return for [{number}].',
  'teamwork.equipment.feedback.checkoutReturnedWithExpense':
    'Returned [{number}] and recorded rental expense.',
  'teamwork.equipment.feedback.checkoutCancelled': 'Cancelled check-out [{number}].',
  'teamwork.equipment.feedback.assetCreated': 'Added equipment [{code}].',
  'teamwork.equipment.feedback.assetUpdated': 'Updated equipment [{code}].',
  'teamwork.equipment.feedback.assetDeleted': 'Deleted equipment asset.',
  'teamwork.equipment.error.generic': 'Could not load or update equipment data. Try again.',
  'teamwork.equipment.error.staleCheckout':
    'This check-out changed elsewhere. Tap "Reload latest" before retrying.',
  'teamwork.equipment.error.staleAsset':
    'This asset changed elsewhere. Tap "Reload latest" before retrying.',
  'teamwork.equipment.error.assetCodeExists': 'This asset code already exists in the organization.',
  'teamwork.equipment.error.assetCheckedOut': 'This asset already has an active check-out.',
  'teamwork.equipment.error.assetNotAvailable': 'This asset is not currently available.',
  'teamwork.equipment.error.assetHasCheckouts': 'Cannot delete an asset with check-out history.',
  'teamwork.equipment.error.checkoutNumberExists': 'This check-out # already exists in the project.',
  'teamwork.equipment.error.checkoutLocked': 'This check-out is closed or cancelled and locked.',
  'teamwork.equipment.error.expenseCurrencyMismatch':
    'Checkout currency does not match project currency for expense handoff.',
  'teamwork.equipment.error.expenseZeroTotal': 'Cannot record an expense for a zero rental total.',
  'teamwork.equipment.error.returnBeforeCheckout': 'Return time cannot be earlier than check-out.',
  'teamwork.equipment.error.assetRequired': 'Select an equipment asset to check out.',
  'teamwork.equipment.error.assetNameRequired': 'Enter an equipment name.',
  'teamwork.equipment.error.codeInvalid':
    'Code must start with a letter/digit and use letters, digits, ., _, or -.',
  'teamwork.equipment.error.dateInvalid': 'Date must be a valid YYYY-MM-DD value.',
  'teamwork.equipment.error.rateInvalid': 'Daily rate must be a non-negative decimal (up to 2dp).',
  'teamwork.equipment.error.rentalDaysInvalid': 'Rental days must be an integer from 0 to 36500.',
  'teamwork.equipment.error.restricted': 'You do not have permission for this action.',

  // Click-Only @Vy Equipment Advisor
  'teamwork.equipment.vy.heading': 'Equipment & rental audit with {gm}',
  'teamwork.equipment.vy.subtitle':
    'Runs on click only. Checks overdue returns, idle rental burn, missing photos, and damage.',
  'teamwork.equipment.vy.scopeAll': 'Whole project',
  'teamwork.equipment.vy.scopeSelectedCheckout': 'Selected check-out',
  'teamwork.equipment.vy.scopeSelectedAsset': 'Selected asset',
  'teamwork.equipment.vy.runBtn': 'Audit equipment with {gm}',
  'teamwork.equipment.vy.refreshBtn': 'Re-run audit with {gm}',
  'teamwork.equipment.vy.running': 'Auditing check-outs and rental burn...',
  'teamwork.equipment.vy.idleHint':
    'Not run yet. Tap above to ask {gm} to audit (never auto-runs on open or filter changes).',
  'teamwork.equipment.vy.badgeAi': 'AI ({gm})',
  'teamwork.equipment.vy.badgeDeterministic': 'Rule check',
  'teamwork.equipment.vy.verdict.healthy': 'Healthy',
  'teamwork.equipment.vy.verdict.attention': 'Needs attention',
  'teamwork.equipment.vy.verdict.critical': 'Critical',
  'teamwork.equipment.vy.humanApprovalNotice':
    '{gm} output is advisory and requires human approval. Never auto-returns, cancels, or posts costs.',
  'teamwork.equipment.vy.rentalRedactedNotice':
    'Accrued rental burn is hidden because only project managers see rental costs.',
  'teamwork.equipment.vy.aiState.ai_off': 'AI is off. Showing deterministic rule audit.',
  'teamwork.equipment.vy.aiState.ai_paused': 'AI is paused. Showing deterministic rule audit.',
  'teamwork.equipment.vy.aiState.budget_exhausted':
    'AI budget exhausted. Showing deterministic rule audit.',
  'teamwork.equipment.vy.aiState.provider_unavailable':
    'AI temporarily unavailable. Showing deterministic rule audit.',
  'teamwork.equipment.vy.aiState.provider_refused':
    'AI refused request. Showing deterministic rule audit.',
  'teamwork.equipment.vy.aiState.busy': 'AI is busy. Showing deterministic rule audit.',
  'teamwork.equipment.vy.statsActiveOverdue':
    'Active: {active} · Overdue: {overdue} · Missing photos: {missingPhotos}',
  'teamwork.equipment.vy.statsRentalBurn': 'Accrued rental burn: {value}',
  'teamwork.equipment.vy.statsRentalBurnZero': '0',
  'teamwork.equipment.vy.statsRentalBurnRestricted': 'Managers only',
  'teamwork.equipment.vy.statsExtra':
    'Damaged/lost: {damaged} · Unrecorded costs: {unrecorded} · Long maint.: {maintenance}',
  'teamwork.equipment.vy.highlightsHeading': 'Key highlights',
  'teamwork.equipment.vy.findingsHeading': 'Risk findings ({count})',
  'teamwork.equipment.vy.findingsEmpty': 'No risk findings detected in the scanned scope.',
  'teamwork.equipment.vy.severity.critical': 'Critical',
  'teamwork.equipment.vy.severity.warn': 'Warning',
  'teamwork.equipment.vy.severity.info': 'Info',
  'teamwork.equipment.vy.priority.high': 'High priority',
  'teamwork.equipment.vy.priority.medium': 'Medium priority',
  'teamwork.equipment.vy.priority.low': 'Low priority',
  'teamwork.equipment.vy.kind.create_followup_task': 'Create follow-up task',
  'teamwork.equipment.vy.kind.create_equipment_audit_note': 'Create audit note',
  'teamwork.equipment.vy.category.overdue_checkout': 'Overdue return',
  'teamwork.equipment.vy.category.idle_rental_burn': 'Idle rental burn',
  'teamwork.equipment.vy.category.missing_return_photo': 'Missing condition photo',
  'teamwork.equipment.vy.category.damaged_or_lost_followup': 'Damaged / lost follow-up',
  'teamwork.equipment.vy.category.maintenance_backlog': 'Maintenance backlog',
  'teamwork.equipment.vy.category.unrecorded_rental_expense': 'Unrecorded rental expense',
  'teamwork.equipment.vy.checklistHeading': 'Equipment audit checklist (draft)',
  'teamwork.equipment.vy.copyChecklistBtn': 'Copy audit checklist',
  'teamwork.equipment.vy.copiedChecklistToast': 'Copied audit checklist to clipboard.',
  'teamwork.equipment.vy.copyChecklistFailed': 'Could not copy checklist. Try again.',
  'teamwork.equipment.vy.checklistNoAutoSend':
    'Draft is for manual review and copy only. The app never sends messages automatically.',
  'teamwork.equipment.vy.proposalsHeading': 'Proposed actions ({count})',
  'teamwork.equipment.vy.proposalsEmpty': 'No new action proposals.',
  'teamwork.equipment.vy.memberReadOnlyHint':
    'Only project managers can apply proposals from {gm}.',
  'teamwork.equipment.vy.archivedApplyDisabled':
    'Cannot apply proposals on archived or template projects.',
  'teamwork.equipment.vy.proposalPreviewHeading': 'Details to be saved on confirmation',
  'teamwork.equipment.vy.proposalFieldTitle': 'Title: {value}',
  'teamwork.equipment.vy.proposalFieldPriority': 'Priority: {value}',
  'teamwork.equipment.vy.proposalFieldTarget': 'Target: {value}',
  'teamwork.equipment.vy.proposalFieldDescription': 'Description: {value}',
  'teamwork.equipment.vy.applyTaskBtn': 'Approve & create follow-up task',
  'teamwork.equipment.vy.applyNoteBtn': 'Approve & create audit note',
  'teamwork.equipment.vy.proposalAppliedTaskBadge': 'Follow-up task created',
  'teamwork.equipment.vy.proposalAppliedNoteBadge': 'Audit note created',
  'teamwork.equipment.vy.applyConfirmTitle': 'Confirm applying {gm} proposal?',
  'teamwork.equipment.vy.applyConfirmBody':
    'Kind: {kind}\nTitle: {title}\nPriority: {priority}\nDescription: {description}\n\nNever auto-returns, cancels, or posts expenses.',
  'teamwork.equipment.vy.applyConfirmProceed': 'Confirm create',
  'teamwork.equipment.vy.proposalAppliedTaskFeedback':
    'Created follow-up task from {gm} proposal.',
  'teamwork.equipment.vy.proposalAppliedNoteFeedback':
    'Created equipment audit note from {gm} proposal.',
};

export const EQUIPMENT_MESSAGES_VI = vi;
export const EQUIPMENT_MESSAGES_EN = en;
