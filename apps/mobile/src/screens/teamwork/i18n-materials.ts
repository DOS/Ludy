// SPDX-License-Identifier: AGPL-3.0-only
// Vietnamese and English copy for Mobile Project Site Material Delivery Receipts,
// BOQ Consumption Variance, Persistent Offline Field Queue, and Click-Only Metered
// @{gm} Material Audit Advisor (Wave 42A Slice 1, issue #12625).
// Uses {gm} placeholder only (zero hardcoded coworker name), zero "Hỏi <coworker>" wording,
// zero em/en dashes, and 100% key + placeholder parity across locales.

const vi = {
  'teamwork.materials.trigger': 'Vật tư CT',
  'teamwork.materials.triggerA11y': 'Mở phiếu nhận vật tư công trường cho dự án {name}',
  'teamwork.materials.title': 'Phiếu nhận vật tư',
  'teamwork.materials.back': 'Quay lại dự án',
  'teamwork.materials.loading': 'Đang tải danh sách phiếu nhận vật tư...',
  'teamwork.materials.loadingDetail': 'Đang tải chi tiết phiếu nhận vật tư...',
  'teamwork.materials.refresh': 'Làm mới',
  'teamwork.materials.loadMore': 'Tải thêm phiếu vật tư',
  'teamwork.materials.loadingMore': 'Đang tải thêm...',
  'teamwork.materials.readOnlyMemberBanner':
    'Chế độ chỉ xem cho thành viên dự án. Chỉ quản lý dự án mới được tạo, sửa, duyệt phiếu nhận vật tư hoặc chạy kiểm tra cùng {gm}.',
  'teamwork.materials.restrictedBanner':
    'Chỉ quản lý dự án mới có quyền truy cập và xử lý phiếu nhận vật tư của dự án này.',
  'teamwork.materials.archivedBanner':
    'Dự án đã lưu trữ (chỉ đọc). Bạn vẫn xem được lịch sử giao nhận vật tư nhưng không thể tạo, sửa, xóa hoặc phê duyệt.',
  'teamwork.materials.offlineBanner':
    'Đang ngoại tuyến hoặc ở chế độ chỉ đọc. Bạn vẫn có thể ghi phiếu mới vào hàng đợi ngoại tuyến trên máy để đồng bộ tự động khi có mạng.',
  'teamwork.materials.offlineBannerReadOnly':
    'Đang ngoại tuyến hoặc ở chế độ chỉ đọc. Dữ liệu máy chủ sẽ được tải lại khi có kết nối mạng.',
  'teamwork.materials.retryConnection': 'Thử kết nối lại',
  'teamwork.materials.form.currencyLabel': 'Tiền tệ phiếu nhận',
  'teamwork.materials.offlineWriteBlocked':
    'Cần kết nối mạng trực tiếp tới máy chủ để sửa, xóa, phê duyệt phiếu hoặc chạy {gm}.',
  'teamwork.materials.unsupportedCurrencyBanner':
    'Dự án đang dùng đơn vị tiền tệ {currency}. Phiếu nhận vật tư hiện chỉ hỗ trợ VND hoặc USD.',

  // KPI & BOQ Consumption Variance
  'teamwork.materials.kpi.heading': 'Tổng hợp tiêu thụ vật tư',
  'teamwork.materials.kpi.approvedSpend': 'Vật tư đã duyệt',
  'teamwork.materials.kpi.pendingSpend': 'Đang chờ duyệt',
  'teamwork.materials.kpi.receiptCounts':
    '{total} phiếu ({draft} nháp · {submitted} chờ duyệt · {approved} đã duyệt · {rejected} từ chối)',
  'teamwork.materials.kpi.unallocatedSpend': 'Chưa gắn BOQ: {approved} duyệt · {pending} chờ',
  'teamwork.materials.kpi.overrunCount': '{count} dòng BOQ vượt dự toán',
  'teamwork.materials.boq.heading': 'Đối chiếu tiêu thụ theo BOQ ({count})',
  'teamwork.materials.boq.empty': 'Chưa có hạng mục BOQ nào phát sinh tiêu thụ vật tư.',
  'teamwork.materials.boq.planned': 'Dự toán: {amount}',
  'teamwork.materials.boq.approved': 'Đã duyệt: {amount}',
  'teamwork.materials.boq.pending': 'Chờ duyệt: {amount}',
  'teamwork.materials.boq.variance': 'Chênh lệch còn lại: {amount}',
  'teamwork.materials.boq.utilization': 'Tỷ lệ tiêu thụ: {pct}%',
  'teamwork.materials.boq.badgeOverBudget': 'Vượt dự toán',
  'teamwork.materials.boq.badgeNearBudget': 'Gần chạm trần (>=85%)',
  'teamwork.materials.boq.badgeHealthy': 'Trong dự toán',
  'teamwork.materials.boq.badgeArchived': 'BOQ đã lưu trữ',
  'teamwork.materials.boq.filterActive': 'Đang lọc theo BOQ: [{code}]',
  'teamwork.materials.boq.clearFilter': 'Bỏ lọc BOQ',
  'teamwork.materials.boq.filterA11y': 'Lọc phiếu vật tư theo hạng mục BOQ {code} {name}',

  // Offline Field Queue
  'teamwork.materials.queue.heading': 'Hàng đợi ngoại tuyến ({count})',
  'teamwork.materials.queue.badge': '{count} chờ đồng bộ',
  'teamwork.materials.queue.subtitle':
    'Phiếu lưu trên thiết bị kèm khóa chống trùng cố định. Bấm đồng bộ khi có mạng để gửi an toàn không tạo bản trùng.',
  'teamwork.materials.queue.syncNow': 'Đồng bộ ngay ({count})',
  'teamwork.materials.queue.syncing': 'Đang đồng bộ...',
  'teamwork.materials.queue.status.pending': 'Chờ đồng bộ',
  'teamwork.materials.queue.status.syncing': 'Đang gửi',
  'teamwork.materials.queue.status.failed': 'Cần kiểm tra',
  'teamwork.materials.queue.editBtn': 'Sửa bản nháp',
  'teamwork.materials.queue.discardBtn': 'Hủy bản lưu',
  'teamwork.materials.queue.discardTitle': 'Xóa phiếu khỏi hàng đợi ngoại tuyến?',
  'teamwork.materials.queue.discardBody':
    'Xóa phiếu "{name}" chưa đồng bộ khỏi thiết bị này? Thao tác này không thể hoàn tác.',
  'teamwork.materials.queue.discardConfirm': 'Xóa khỏi hàng đợi',
  'teamwork.materials.queue.outcomeUnknownHint':
    'Lần gửi trước bị mất mạng chưa rõ kết quả máy chủ. Hãy bấm Đồng bộ trước để tránh tạo phiếu trùng.',
  'teamwork.materials.queue.idempotencyExpiredHint':
    'Khóa chống trùng trên máy chủ chỉ lưu trong 7 ngày và bản lưu này đã quá hạn an toàn 6 ngày. Hãy kiểm tra danh sách phiếu trên máy chủ rồi xóa bản lưu hoặc tạo lại thủ công để tránh trùng phiếu.',
  'teamwork.materials.queue.savedOffline':
    'Đã lưu {count} dòng vật tư vào hàng đợi ngoại tuyến. Hệ thống sẽ đồng bộ khi có mạng mà không tạo trùng.',
  'teamwork.materials.queue.networkFallbackSaved':
    'Mất kết nối khi gửi máy chủ. Đã chuyển {count} dòng còn lại vào hàng đợi ngoại tuyến với cùng khóa chống trùng.',
  'teamwork.materials.queue.draftUpdated': 'Đã cập nhật bản nháp trong hàng đợi ngoại tuyến.',
  'teamwork.materials.queue.draftAlreadySyncingOrSynced':
    'Bản nháp này đang được đồng bộ hoặc đã gửi lên máy chủ. Hãy đóng cửa sổ và kiểm tra trong danh sách phiếu.',
  'teamwork.materials.queue.draftDiscarded': 'Đã xóa bản nháp khỏi hàng đợi ngoại tuyến.',
  'teamwork.materials.queue.syncDone': 'Đã đồng bộ {synced} phiếu nhận vật tư lên máy chủ.',
  'teamwork.materials.queue.syncPartial':
    'Đã đồng bộ {synced} phiếu, còn {remaining} phiếu chờ thử lại hoặc cần chỉnh sửa.',
  'teamwork.materials.queue.syncStillOffline':
    'Vẫn chưa kết nối được máy chủ. Phiếu được giữ nguyên trong hàng đợi ngoại tuyến.',
  'teamwork.materials.queue.queueFull':
    'Hàng đợi ngoại tuyến đã đầy (tối đa {max} phiếu). Hãy đồng bộ hoặc xóa bớt trước khi thêm mới.',
  'teamwork.materials.queue.tooLarge':
    'Dữ liệu hàng đợi ngoại tuyến vượt giới hạn lưu trữ an toàn trên thiết bị. Hãy rút gọn ghi chú hoặc đồng bộ bớt phiếu trước khi lưu thêm.',
  'teamwork.materials.queue.disconnectWarning':
    'Đang có {count} phiếu nhận vật tư chưa đồng bộ trong hàng đợi ngoại tuyến. Ngắt kết nối sẽ xóa vĩnh viễn các phiếu này khỏi thiết bị.',
  'teamwork.materials.queue.attemptsMeta': 'Đã thử {attempts} lần',

  // Filters & Statuses
  'teamwork.materials.filter.all': 'Tất cả',
  'teamwork.materials.status.draft': 'Nháp',
  'teamwork.materials.status.submitted': 'Chờ duyệt',
  'teamwork.materials.status.approved': 'Đã duyệt',
  'teamwork.materials.status.rejected': 'Đã từ chối',
  'teamwork.materials.searchPlaceholder': 'Tìm tên vật tư, số phiếu, nhà cung cấp...',
  'teamwork.materials.searchA11y': 'Tìm kiếm phiếu nhận vật tư',
  'teamwork.materials.searchClear': 'Xóa tìm',

  // List & Empty
  'teamwork.materials.listHeading': 'Danh sách phiếu nhận vật tư ({count})',
  'teamwork.materials.emptyTitle': 'Chưa có phiếu nhận vật tư nào',
  'teamwork.materials.emptyBody':
    'Ghi nhận vật tư giao đến công trường, đối chiếu hạng mục BOQ và gắn nhật ký công trường làm bằng chứng ảnh giao hàng.',
  'teamwork.materials.emptyFilter': 'Không có phiếu vật tư nào khớp bộ lọc hiện tại.',
  'teamwork.materials.card.qtyLine': '{qty} {unit} x {unitCost}',
  'teamwork.materials.card.supplier': 'NCC: {name}',
  'teamwork.materials.card.deliveryDate': 'Ngày giao: {date}',
  'teamwork.materials.card.receiptNumber': 'Số phiếu: {num}',
  'teamwork.materials.card.boqLine': 'BOQ: [{code}] {name}',
  'teamwork.materials.card.boqUnallocated': 'Chưa gắn BOQ',
  'teamwork.materials.card.siteLogBadge': 'Nhật ký CT: {date} ({photos} ảnh)',
  'teamwork.materials.card.siteLogNoLink': 'Chưa gắn nhật ký công trường',
  'teamwork.materials.card.expenseRecorded': 'Đã ghi chi phí dự án',
  'teamwork.materials.card.lockedBadge': 'Đã khóa',
  'teamwork.materials.card.selectA11y': 'Xem chi tiết phiếu vật tư {name}',

  // Detail & Actions
  'teamwork.materials.detail.heading': 'Chi tiết phiếu nhận vật tư',
  'teamwork.materials.detail.backToList': 'Danh sách phiếu',
  'teamwork.materials.detail.quantity': 'Số lượng: {qty} {unit}',
  'teamwork.materials.detail.unitCost': 'Đơn giá: {amount}',
  'teamwork.materials.detail.totalAmount': 'Thành tiền: {amount}',
  'teamwork.materials.detail.deliveryDate': 'Ngày giao hàng: {date}',
  'teamwork.materials.detail.supplierName': 'Nhà cung cấp: {name}',
  'teamwork.materials.detail.supplierContact': 'Liên hệ NCC: {contact}',
  'teamwork.materials.detail.boqLinked': 'Hạng mục BOQ: [{code}] {name}',
  'teamwork.materials.detail.boqArchivedWarning': 'Hạng mục BOQ [{code}] đã lưu trữ',
  'teamwork.materials.detail.siteLogTitle': 'Bằng chứng Nhật ký CT: {title}',
  'teamwork.materials.detail.siteLogMeta': 'Ngày {date} · {photos} ảnh hiện trường',
  'teamwork.materials.detail.notesLabel': 'Ghi chú',
  'teamwork.materials.detail.decidedBy': 'Quyết định bởi {name} lúc {time}',
  'teamwork.materials.detail.lockedHint':
    'Phiếu đã được quyết định nên bị khóa cố định, không thể chỉnh sửa hoặc xóa.',
  'teamwork.materials.action.newReceipt': 'Ghi phiếu vật tư',
  'teamwork.materials.action.editReceipt': 'Sửa phiếu',
  'teamwork.materials.action.decideReceipt': 'Duyệt / Từ chối',
  'teamwork.materials.action.deleteReceipt': 'Xóa phiếu',
  'teamwork.materials.action.reloadLatest': 'Tải bản mới nhất',
  'teamwork.materials.action.cancel': 'Hủy',
  'teamwork.materials.action.save': 'Lưu thay đổi',
  'teamwork.materials.action.createOnline': 'Lưu phiếu lên máy chủ',
  'teamwork.materials.action.saveOffline': 'Lưu vào hàng đợi ngoại tuyến',

  // Delete confirmation
  'teamwork.materials.delete.title': 'Xóa phiếu nhận vật tư?',
  'teamwork.materials.delete.body':
    'Xóa phiếu "{name}"? Phiếu đã phê duyệt hoặc đã bị từ chối không thể xóa.',
  'teamwork.materials.delete.confirm': 'Xác nhận xóa',

  // Multi-line Create / Single Edit Form
  'teamwork.materials.form.createTitle': 'Ghi phiếu nhận vật tư công trường',
  'teamwork.materials.form.editTitle': 'Sửa phiếu nhận vật tư',
  'teamwork.materials.form.editQueuedTitle': 'Sửa phiếu trong hàng đợi ngoại tuyến',
  'teamwork.materials.form.headerSection': 'Thông tin chung của đợt giao hàng',
  'teamwork.materials.form.deliveryDateLabel': 'Ngày giao hàng (YYYY-MM-DD, bắt buộc)',
  'teamwork.materials.form.receiptNumberLabel': 'Số phiếu giao hàng / hóa đơn (tùy chọn)',
  'teamwork.materials.form.receiptNumberPlaceholder': 'Ví dụ: PNK-2026-041',
  'teamwork.materials.form.statusLabel': 'Trạng thái phiếu',
  'teamwork.materials.form.supplierNameLabel': 'Tên nhà cung cấp (tùy chọn)',
  'teamwork.materials.form.supplierNamePlaceholder': 'Ví dụ: Vật liệu xây dựng Hòa Phát',
  'teamwork.materials.form.supplierContactLabel': 'Người giao / SĐT nhà cung cấp (tùy chọn)',
  'teamwork.materials.form.supplierContactPlaceholder': 'Ví dụ: Anh Hùng - 0908...',
  'teamwork.materials.form.budgetLineLabel': 'Hạng mục dự toán BOQ (tùy chọn)',
  'teamwork.materials.form.noBudgetLine': 'Không gắn dòng BOQ',
  'teamwork.materials.form.archivedBudgetLineTag': '[{code}] {name} (đã lưu trữ)',
  'teamwork.materials.form.siteLogLabel': 'Nhật ký công trường làm bằng chứng ảnh (tùy chọn)',
  'teamwork.materials.form.noSiteLog': 'Không gắn nhật ký công trường',
  'teamwork.materials.form.siteLogOption': '{date} · {title} ({photos} ảnh)',
  'teamwork.materials.form.notesLabel': 'Ghi chú hiện trường (tùy chọn)',
  'teamwork.materials.form.notesPlaceholder': 'Tình trạng hàng hóa, vị trí tập kết, chênh lệch...',
  'teamwork.materials.form.linesSection': 'Danh mục vật tư giao nhận ({count} dòng)',
  'teamwork.materials.form.lineHeading': 'Dòng vật tư #{num}',
  'teamwork.materials.form.addLineBtn': 'Thêm dòng vật tư',
  'teamwork.materials.form.removeLineBtn': 'Xóa dòng',
  'teamwork.materials.form.materialNameLabel': 'Tên vật tư (bắt buộc)',
  'teamwork.materials.form.materialNamePlaceholder': 'Ví dụ: Xi măng PCB40 Hà Tiên',
  'teamwork.materials.form.unitLabel': 'Đơn vị tính (bắt buộc)',
  'teamwork.materials.form.unitPlaceholder': 'Ví dụ: bao, m3, kg, cây',
  'teamwork.materials.form.quantityLabel': 'Số lượng (tối đa 4 số lẻ, bắt buộc)',
  'teamwork.materials.form.quantityPlaceholder': 'Ví dụ: 120 hoặc 12.5',
  'teamwork.materials.form.unitCostLabel': 'Đơn giá ({currency}, bắt buộc)',
  'teamwork.materials.form.unitCostPlaceholder': 'Ví dụ: 95000',
  'teamwork.materials.form.lineTotalPreview': 'Thành tiền dòng: {total}',
  'teamwork.materials.form.batchTotalTitle': 'Tổng cộng đợt giao ({count} dòng)',
  'teamwork.materials.form.zeroTotalHint':
    'Tổng giá trị bằng 0 nên khi phê duyệt sẽ không tạo chi phí dự án.',

  // Decide Receipt Modal
  'teamwork.materials.decide.title': 'Quyết định phiếu nhận vật tư',
  'teamwork.materials.decide.humanApprovalNotice':
    'Phê duyệt tài chính do người quản lý thực hiện. Sau khi phê duyệt hoặc từ chối, phiếu sẽ bị khóa cố định.',
  'teamwork.materials.decide.approveTab': 'Phê duyệt',
  'teamwork.materials.decide.rejectTab': 'Từ chối',
  'teamwork.materials.decide.recordExpenseLabel':
    'Tự động ghi nhận chi phí dự án cho phiếu vật tư này',
  'teamwork.materials.decide.recordExpenseZeroHint':
    'Tổng tiền bằng 0 nên tắt tự động ghi chi phí dự án.',
  'teamwork.materials.decide.recordExpenseBoqArchivedHint':
    'Hạng mục BOQ [{code}] đã lưu trữ nên tắt tự động ghi chi phí dự án. Bạn vẫn có thể phê duyệt phiếu mà không tạo chi phí.',
  'teamwork.materials.decide.incurredOnLabel': 'Ngày phát sinh chi phí (YYYY-MM-DD)',
  'teamwork.materials.decide.billableLabel': 'Chi phí có thể xuất hóa đơn lại cho khách hàng',
  'teamwork.materials.decide.rejectHint':
    'Phiếu bị từ chối sẽ không cộng vào chi phí vật tư đã duyệt và không tạo chi phí dự án.',
  'teamwork.materials.decide.notesLabel': 'Ghi chú phê duyệt / Lý do từ chối (tùy chọn)',
  'teamwork.materials.decide.notesPlaceholder': 'Nhập căn cứ nghiệm thu vật tư hoặc lý do từ chối...',
  'teamwork.materials.decide.confirmApproveBtn': 'Xác nhận phê duyệt',
  'teamwork.materials.decide.confirmRejectBtn': 'Xác nhận từ chối',
  'teamwork.materials.decide.confirmAlertTitle': 'Xác nhận quyết định phiếu vật tư?',
  'teamwork.materials.decide.confirmAlertApproveBody':
    'Phê duyệt "{name}" với tổng giá trị {total}? Phiếu sẽ bị khóa cố định sau khi duyệt.',
  'teamwork.materials.decide.confirmAlertRejectBody':
    'Từ chối phiếu "{name}"? Phiếu sẽ bị khóa cố định và không ghi chi phí.',
  'teamwork.materials.decide.confirmAlertProceed': 'Đồng ý thực hiện',

  // Feedbacks & Errors
  'teamwork.materials.feedback.created': 'Đã tạo phiếu nhận vật tư.',
  'teamwork.materials.feedback.createdBatch': 'Đã tạo {count} phiếu nhận vật tư.',
  'teamwork.materials.feedback.updated': 'Đã cập nhật phiếu nhận vật tư.',
  'teamwork.materials.feedback.deleted': 'Đã xóa phiếu nhận vật tư.',
  'teamwork.materials.feedback.approved': 'Đã phê duyệt phiếu nhận vật tư.',
  'teamwork.materials.feedback.approvedWithExpense':
    'Đã phê duyệt phiếu nhận vật tư và ghi nhận chi phí dự án.',
  'teamwork.materials.feedback.rejected': 'Đã từ chối phiếu nhận vật tư.',
  'teamwork.materials.error.generic': 'Chưa tải hoặc cập nhật được phiếu vật tư. Hãy thử lại.',
  'teamwork.materials.error.loadMoreFailed': 'Không tải thêm được danh sách phiếu. Hãy thử lại.',
  'teamwork.materials.error.staleReceipt':
    'Phiếu nhận vật tư vừa được cập nhật ở nơi khác. Hãy bấm "Tải bản mới nhất" rồi kiểm tra lại.',
  'teamwork.materials.error.receiptLocked':
    'Phiếu đã được phê duyệt hoặc từ chối nên không thể chỉnh sửa, quyết định lại hoặc xóa.',
  'teamwork.materials.error.boqArchived':
    'Hạng mục BOQ đã lưu trữ nên không thể gắn mới hoặc ghi chi phí tự động.',
  'teamwork.materials.error.materialNameRequired': 'Vui lòng nhập tên vật tư cho dòng #{num}.',
  'teamwork.materials.error.unitRequired': 'Vui lòng nhập đơn vị tính cho dòng #{num}.',
  'teamwork.materials.error.quantityInvalid':
    'Số lượng ở dòng #{num} phải lớn hơn 0 (tối đa 4 số lẻ, tránh dạng mơ hồ như 1.000).',
  'teamwork.materials.error.unitCostInvalid':
    'Đơn giá ở dòng #{num} phải lớn hơn hoặc bằng 0 và đúng định dạng tiền tệ.',
  'teamwork.materials.error.totalOverflow': 'Tổng thành tiền ở dòng #{num} vượt quá giới hạn cho phép.',
  'teamwork.materials.error.dateInvalid': 'Ngày phải theo định dạng YYYY-MM-DD hợp lệ.',

  // Click-Only @Vy Material Audit Advisor
  'teamwork.materials.vy.heading': 'Kiểm tra thất thoát vật tư cùng {gm}',
  'teamwork.materials.vy.subtitle':
    'Chỉ chạy khi bạn bấm nút. Đối chiếu BOQ, chênh lệch đơn giá, trùng phiếu và ảnh nhật ký công trường.',
  'teamwork.materials.vy.scopeAll': 'Tất cả phiếu',
  'teamwork.materials.vy.scopeSelected': 'Phiếu đang xem',
  'teamwork.materials.vy.runBtn': 'Kiểm tra vật tư với {gm}',
  'teamwork.materials.vy.refreshBtn': 'Chạy kiểm tra lại với {gm}',
  'teamwork.materials.vy.running': 'Đang rà soát phiếu vật tư...',
  'teamwork.materials.vy.idleHint':
    'Chưa chạy kiểm tra. Bấm nút phía trên để {gm} rà soát rủi ro thất thoát và vượt BOQ (không tự chạy khi mở màn hình).',
  'teamwork.materials.vy.badgeAi': 'AI ({gm})',
  'teamwork.materials.vy.badgeDeterministic': 'Kiểm tra quy tắc (Deterministic)',
  'teamwork.materials.vy.humanApprovalNotice':
    'Kết quả từ {gm} chỉ để tham khảo và cần người xác nhận. Áp dụng đề xuất chỉ tạo việc xác minh hoặc ghi chú kiểm tra, tuyệt đối không tự duyệt phiếu hay tạo chi phí.',
  'teamwork.materials.vy.aiState.off': 'AI đang tắt. Hiển thị kết quả kiểm tra bằng quy tắc.',
  'teamwork.materials.vy.aiState.paused': 'AI đang tạm dừng. Hiển thị kết quả kiểm tra bằng quy tắc.',
  'teamwork.materials.vy.aiState.budget': 'Đã hết ngân sách AI. Hiển thị kết quả kiểm tra bằng quy tắc.',
  'teamwork.materials.vy.aiState.forbidden': 'Không có quyền dùng AI. Hiển thị kết quả kiểm tra bằng quy tắc.',
  'teamwork.materials.vy.aiState.busy': 'Hệ thống AI đang bận. Hiển thị kết quả kiểm tra bằng quy tắc.',
  'teamwork.materials.vy.aiState.refused': 'AI từ chối yêu cầu. Hiển thị kết quả kiểm tra bằng quy tắc.',
  'teamwork.materials.vy.aiState.unavailable': 'AI tạm không khả dụng. Hiển thị kết quả kiểm tra bằng quy tắc.',
  'teamwork.materials.vy.statsLine':
    'Quét {receipts} phiếu · {pending} chờ duyệt · {critical} nghiêm trọng · {warn} cảnh báo',
  'teamwork.materials.vy.statsMoneyLine': 'Chờ duyệt: {pending} · Đã duyệt: {approved}',
  'teamwork.materials.vy.highlightsHeading': 'Tóm tắt điểm chính',
  'teamwork.materials.vy.findingsHeading': 'Phát hiện rủi ro ({count})',
  'teamwork.materials.vy.findingsEmpty': 'Không phát hiện rủi ro đáng chú ý nào trong phạm vi đã quét.',
  'teamwork.materials.vy.severity.critical': 'Nghiêm trọng',
  'teamwork.materials.vy.severity.warn': 'Cảnh báo',
  'teamwork.materials.vy.severity.info': 'Thông tin',
  'teamwork.materials.vy.priority.high': 'Ưu tiên cao',
  'teamwork.materials.vy.priority.medium': 'Ưu tiên vừa',
  'teamwork.materials.vy.priority.low': 'Ưu tiên thấp',
  'teamwork.materials.vy.kind.create_verification_task': 'Tạo việc xác minh hiện trường',
  'teamwork.materials.vy.kind.create_audit_note': 'Tạo ghi chú kiểm tra nội bộ',
  'teamwork.materials.vy.flag.NO_RECEIPTS': 'Chưa có phiếu vật tư',
  'teamwork.materials.vy.flag.NO_PENDING_RECEIPTS': 'Không có phiếu chờ duyệt',
  'teamwork.materials.vy.flag.BOQ_OVER_BUDGET': 'Vượt dự toán BOQ',
  'teamwork.materials.vy.flag.BOQ_NEAR_BUDGET': 'Gần chạm trần BOQ',
  'teamwork.materials.vy.flag.BOQ_LINE_ARCHIVED': 'Dòng BOQ đã lưu trữ',
  'teamwork.materials.vy.flag.BOQ_UNALLOCATED': 'Chưa gắn dòng BOQ',
  'teamwork.materials.vy.flag.MISSING_SITE_LOG': 'Thiếu nhật ký công trường',
  'teamwork.materials.vy.flag.DRAFT_SITE_LOG': 'Nhật ký còn nháp',
  'teamwork.materials.vy.flag.SITE_LOG_NO_PHOTOS': 'Nhật ký chưa có ảnh',
  'teamwork.materials.vy.flag.DUPLICATE_RECEIPT_NUMBER': 'Trùng số phiếu giao hàng',
  'teamwork.materials.vy.flag.POTENTIAL_DUPLICATE_DELIVERY': 'Nghi trùng đợt giao hàng',
  'teamwork.materials.vy.flag.UNIT_PRICE_SPIKE': 'Đơn giá tăng đột biến',
  'teamwork.materials.vy.flag.ZERO_TOTAL_RECEIPT': 'Phiếu tổng tiền bằng 0',
  'teamwork.materials.vy.flag.STALE_SUBMITTED_RECEIPT': 'Phiếu chờ duyệt quá hạn',
  'teamwork.materials.vy.flag.INCOMPLETE_RECEIPT_REFERENCE': 'Thiếu số phiếu / NCC',
  'teamwork.materials.vy.checklistHeading': 'Danh sách cần làm rõ với công trường / NCC (bản nháp)',
  'teamwork.materials.vy.copyChecklistBtn': 'Sao chép danh sách làm rõ',
  'teamwork.materials.vy.copiedChecklistToast': 'Đã sao chép danh sách làm rõ vào bộ nhớ tạm.',
  'teamwork.materials.vy.copyChecklistFailed': 'Không sao chép được nội dung. Hãy thử lại.',
  'teamwork.materials.vy.checklistNoAutoSend':
    'Bản nháp chỉ để bạn sao chép kiểm tra, ứng dụng không bao giờ tự gửi tin nhắn ra ngoài.',
  'teamwork.materials.vy.proposalsHeading': 'Đề xuất kiểm tra ({count})',
  'teamwork.materials.vy.proposalsEmpty': 'Không có đề xuất kiểm tra mới.',
  'teamwork.materials.vy.applyTaskBtn': 'Áp dụng (tạo việc xác minh)',
  'teamwork.materials.vy.applyNoteBtn': 'Áp dụng (tạo ghi chú kiểm tra)',
  'teamwork.materials.vy.proposalAppliedBadge': 'Đã áp dụng đề xuất',
  'teamwork.materials.vy.applyConfirmTitle': 'Áp dụng đề xuất kiểm tra từ {gm}?',
  'teamwork.materials.vy.applyConfirmTaskBody':
    'Tạo đầu việc xác minh "{title}" trong dự án? Thao tác này không duyệt phiếu hay tạo chi phí.',
  'teamwork.materials.vy.applyConfirmNoteBody':
    'Tạo ghi chú kiểm tra "{title}" cho dự án? Thao tác này không duyệt phiếu hay tạo chi phí.',
  'teamwork.materials.vy.applyConfirmProceed': 'Xác nhận tạo',
  'teamwork.materials.vy.proposalAppliedTaskFeedback':
    'Đã tạo việc xác minh từ đề xuất của {gm}.',
  'teamwork.materials.vy.proposalAppliedNoteFeedback':
    'Đã tạo ghi chú kiểm tra từ đề xuất của {gm}.',
  'teamwork.materials.vy.archivedApplyDisabled':
    'Dự án đã lưu trữ nên không thể áp dụng đề xuất mới.',
} as const;

const en: Record<keyof typeof vi, string> = {
  'teamwork.materials.trigger': 'Materials',
  'teamwork.materials.triggerA11y': 'Open site material delivery receipts for project {name}',
  'teamwork.materials.title': 'Material Receipts',
  'teamwork.materials.back': 'Back to project',
  'teamwork.materials.loading': 'Loading site material delivery receipts...',
  'teamwork.materials.loadingDetail': 'Loading material receipt details...',
  'teamwork.materials.refresh': 'Refresh',
  'teamwork.materials.loadMore': 'Load more receipts',
  'teamwork.materials.loadingMore': 'Loading more...',
  'teamwork.materials.readOnlyMemberBanner':
    'Read-only mode for project members. Only project managers can create, edit, decide material receipts, or run {gm} audits.',
  'teamwork.materials.restrictedBanner':
    'Only project managers can access and manage site material delivery receipts for this project.',
  'teamwork.materials.archivedBanner':
    'This project is archived (read-only). You can inspect delivery history, but cannot create, edit, delete, or approve.',
  'teamwork.materials.offlineBanner':
    'Offline or read-only mode. You can still queue new site receipts locally and sync cleanly once back online.',
  'teamwork.materials.offlineBannerReadOnly':
    'Offline or read-only mode. Server receipts will refresh once you are back online.',
  'teamwork.materials.retryConnection': 'Retry connection',
  'teamwork.materials.form.currencyLabel': 'Receipt currency',
  'teamwork.materials.offlineWriteBlocked':
    'A live server connection is required to edit, delete, decide receipts, or run {gm}.',
  'teamwork.materials.unsupportedCurrencyBanner':
    'This project uses {currency}. Site material receipts currently support VND or USD only.',

  // KPI & BOQ Consumption Variance
  'teamwork.materials.kpi.heading': 'Material consumption overview',
  'teamwork.materials.kpi.approvedSpend': 'Approved material spend',
  'teamwork.materials.kpi.pendingSpend': 'Pending exposure',
  'teamwork.materials.kpi.receiptCounts':
    '{total} receipts ({draft} draft · {submitted} pending · {approved} approved · {rejected} rejected)',
  'teamwork.materials.kpi.unallocatedSpend': 'Unallocated: {approved} approved · {pending} pending',
  'teamwork.materials.kpi.overrunCount': '{count} BOQ lines over budget',
  'teamwork.materials.boq.heading': 'BOQ consumption variance ({count})',
  'teamwork.materials.boq.empty': 'No BOQ lines have recorded material consumption yet.',
  'teamwork.materials.boq.planned': 'Planned: {amount}',
  'teamwork.materials.boq.approved': 'Approved: {amount}',
  'teamwork.materials.boq.pending': 'Pending: {amount}',
  'teamwork.materials.boq.variance': 'Remaining variance: {amount}',
  'teamwork.materials.boq.utilization': 'Utilization: {pct}%',
  'teamwork.materials.boq.badgeOverBudget': 'Over budget',
  'teamwork.materials.boq.badgeNearBudget': 'Near budget (>=85%)',
  'teamwork.materials.boq.badgeHealthy': 'On budget',
  'teamwork.materials.boq.badgeArchived': 'BOQ archived',
  'teamwork.materials.boq.filterActive': 'Filtered by BOQ: [{code}]',
  'teamwork.materials.boq.clearFilter': 'Clear BOQ filter',
  'teamwork.materials.boq.filterA11y': 'Filter material receipts by BOQ line {code} {name}',

  // Offline Field Queue
  'teamwork.materials.queue.heading': 'Offline field queue ({count})',
  'teamwork.materials.queue.badge': '{count} queued',
  'teamwork.materials.queue.subtitle':
    'Saved locally with stable idempotency keys. Sync when back online without creating duplicates.',
  'teamwork.materials.queue.syncNow': 'Sync now ({count})',
  'teamwork.materials.queue.syncing': 'Syncing...',
  'teamwork.materials.queue.status.pending': 'Pending sync',
  'teamwork.materials.queue.status.syncing': 'Syncing',
  'teamwork.materials.queue.status.failed': 'Needs review',
  'teamwork.materials.queue.editBtn': 'Edit draft',
  'teamwork.materials.queue.discardBtn': 'Discard',
  'teamwork.materials.queue.discardTitle': 'Discard queued offline receipt?',
  'teamwork.materials.queue.discardBody':
    'Remove unsynced receipt "{name}" from this device? This cannot be undone.',
  'teamwork.materials.queue.discardConfirm': 'Discard draft',
  'teamwork.materials.queue.outcomeUnknownHint':
    'Previous submit lost connection before confirmation. Sync first before editing to avoid duplicates.',
  'teamwork.materials.queue.idempotencyExpiredHint':
    'Server idempotency keys expire after 7 days and this draft passed the 6-day safety limit. Check the server list first, then discard this draft or re-create manually to avoid duplicates.',
  'teamwork.materials.queue.savedOffline':
    'Saved {count} material line(s) to the offline queue. They will sync without duplicates when back online.',
  'teamwork.materials.queue.networkFallbackSaved':
    'Network dropped while submitting. Saved {count} remaining line(s) to the offline queue with the same idempotency key.',
  'teamwork.materials.queue.draftUpdated': 'Updated queued offline receipt draft.',
  'teamwork.materials.queue.draftAlreadySyncingOrSynced':
    'This draft is already syncing or has been sent to the server. Close this dialog and edit the synced receipt in the list.',
  'teamwork.materials.queue.draftDiscarded': 'Discarded queued offline receipt draft.',
  'teamwork.materials.queue.syncDone': 'Synced {synced} material delivery receipt(s) to the server.',
  'teamwork.materials.queue.syncPartial':
    'Synced {synced} receipt(s); {remaining} still pending retry or review.',
  'teamwork.materials.queue.syncStillOffline':
    'Server is still unreachable. Queued receipts remain safely saved offline.',
  'teamwork.materials.queue.queueFull':
    'Offline queue is full (max {max} receipts). Sync or discard existing drafts first.',
  'teamwork.materials.queue.tooLarge':
    'Offline queue exceeds secure device storage capacity. Shorten notes or sync existing drafts before saving more.',
  'teamwork.materials.queue.disconnectWarning':
    '{count} unsynced material delivery receipt(s) are still in the offline queue. Disconnecting will permanently erase them from this device.',
  'teamwork.materials.queue.attemptsMeta': '{attempts} sync attempt(s)',

  // Filters & Statuses
  'teamwork.materials.filter.all': 'All',
  'teamwork.materials.status.draft': 'Draft',
  'teamwork.materials.status.submitted': 'Submitted',
  'teamwork.materials.status.approved': 'Approved',
  'teamwork.materials.status.rejected': 'Rejected',
  'teamwork.materials.searchPlaceholder': 'Search material, receipt number, supplier...',
  'teamwork.materials.searchA11y': 'Search material delivery receipts',
  'teamwork.materials.searchClear': 'Clear',

  // List & Empty
  'teamwork.materials.listHeading': 'Material delivery receipts ({count})',
  'teamwork.materials.emptyTitle': 'No material delivery receipts yet',
  'teamwork.materials.emptyBody':
    'Record on-site deliveries, track BOQ budget variance, and attach Daily Site Logs for delivery photo proof.',
  'teamwork.materials.emptyFilter': 'No material receipts match the current filters.',
  'teamwork.materials.card.qtyLine': '{qty} {unit} x {unitCost}',
  'teamwork.materials.card.supplier': 'Supplier: {name}',
  'teamwork.materials.card.deliveryDate': 'Delivered: {date}',
  'teamwork.materials.card.receiptNumber': 'Receipt #: {num}',
  'teamwork.materials.card.boqLine': 'BOQ: [{code}] {name}',
  'teamwork.materials.card.boqUnallocated': 'No BOQ linked',
  'teamwork.materials.card.siteLogBadge': 'Site log: {date} ({photos} photos)',
  'teamwork.materials.card.siteLogNoLink': 'No site log linked',
  'teamwork.materials.card.expenseRecorded': 'Project expense recorded',
  'teamwork.materials.card.lockedBadge': 'Locked',
  'teamwork.materials.card.selectA11y': 'Open material receipt {name}',

  // Detail & Actions
  'teamwork.materials.detail.heading': 'Material receipt details',
  'teamwork.materials.detail.backToList': 'All receipts',
  'teamwork.materials.detail.quantity': 'Quantity: {qty} {unit}',
  'teamwork.materials.detail.unitCost': 'Unit cost: {amount}',
  'teamwork.materials.detail.totalAmount': 'Total amount: {amount}',
  'teamwork.materials.detail.deliveryDate': 'Delivery date: {date}',
  'teamwork.materials.detail.supplierName': 'Supplier: {name}',
  'teamwork.materials.detail.supplierContact': 'Supplier contact: {contact}',
  'teamwork.materials.detail.boqLinked': 'BOQ line: [{code}] {name}',
  'teamwork.materials.detail.boqArchivedWarning': 'Linked BOQ line [{code}] is archived',
  'teamwork.materials.detail.siteLogTitle': 'Site log evidence: {title}',
  'teamwork.materials.detail.siteLogMeta': 'Date {date} · {photos} site photos',
  'teamwork.materials.detail.notesLabel': 'Notes',
  'teamwork.materials.detail.decidedBy': 'Decided by {name} at {time}',
  'teamwork.materials.detail.lockedHint':
    'This receipt has been decided and is locked from further edits or deletion.',
  'teamwork.materials.action.newReceipt': 'New receipt',
  'teamwork.materials.action.editReceipt': 'Edit receipt',
  'teamwork.materials.action.decideReceipt': 'Approve / Reject',
  'teamwork.materials.action.deleteReceipt': 'Delete receipt',
  'teamwork.materials.action.reloadLatest': 'Reload latest',
  'teamwork.materials.action.cancel': 'Cancel',
  'teamwork.materials.action.save': 'Save changes',
  'teamwork.materials.action.createOnline': 'Save receipt',
  'teamwork.materials.action.saveOffline': 'Save to offline queue',

  // Delete confirmation
  'teamwork.materials.delete.title': 'Delete material receipt?',
  'teamwork.materials.delete.body':
    'Delete receipt "{name}"? Approved or rejected receipts cannot be deleted.',
  'teamwork.materials.delete.confirm': 'Delete receipt',

  // Multi-line Create / Single Edit Form
  'teamwork.materials.form.createTitle': 'Record site material delivery',
  'teamwork.materials.form.editTitle': 'Edit material receipt',
  'teamwork.materials.form.editQueuedTitle': 'Edit queued offline receipt',
  'teamwork.materials.form.headerSection': 'Delivery header details',
  'teamwork.materials.form.deliveryDateLabel': 'Delivery date (YYYY-MM-DD, required)',
  'teamwork.materials.form.receiptNumberLabel': 'Delivery receipt / ticket number (optional)',
  'teamwork.materials.form.receiptNumberPlaceholder': 'Example: DR-2026-041',
  'teamwork.materials.form.statusLabel': 'Receipt status',
  'teamwork.materials.form.supplierNameLabel': 'Supplier name (optional)',
  'teamwork.materials.form.supplierNamePlaceholder': 'Example: Hoa Phat Materials Co.',
  'teamwork.materials.form.supplierContactLabel': 'Driver / supplier contact (optional)',
  'teamwork.materials.form.supplierContactPlaceholder': 'Example: Mr. Hung - 0908...',
  'teamwork.materials.form.budgetLineLabel': 'BOQ budget line (optional)',
  'teamwork.materials.form.noBudgetLine': 'No BOQ line linked',
  'teamwork.materials.form.archivedBudgetLineTag': '[{code}] {name} (archived)',
  'teamwork.materials.form.siteLogLabel': 'Linked Daily Site Log photo proof (optional)',
  'teamwork.materials.form.noSiteLog': 'No site log linked',
  'teamwork.materials.form.siteLogOption': '{date} · {title} ({photos} photos)',
  'teamwork.materials.form.notesLabel': 'Field notes (optional)',
  'teamwork.materials.form.notesPlaceholder': 'Delivery condition, staging area, discrepancies...',
  'teamwork.materials.form.linesSection': 'Material line items ({count})',
  'teamwork.materials.form.lineHeading': 'Line item #{num}',
  'teamwork.materials.form.addLineBtn': 'Add line item',
  'teamwork.materials.form.removeLineBtn': 'Remove line',
  'teamwork.materials.form.materialNameLabel': 'Material name (required)',
  'teamwork.materials.form.materialNamePlaceholder': 'Example: Ha Tien PCB40 Cement',
  'teamwork.materials.form.unitLabel': 'Unit (required)',
  'teamwork.materials.form.unitPlaceholder': 'Example: bag, m3, kg, pcs',
  'teamwork.materials.form.quantityLabel': 'Quantity (up to 4 decimals, required)',
  'teamwork.materials.form.quantityPlaceholder': 'Example: 120 or 12.5',
  'teamwork.materials.form.unitCostLabel': 'Unit cost ({currency}, required)',
  'teamwork.materials.form.unitCostPlaceholder': 'Example: 95000',
  'teamwork.materials.form.lineTotalPreview': 'Line total: {total}',
  'teamwork.materials.form.batchTotalTitle': 'Delivery total ({count} line(s))',
  'teamwork.materials.form.zeroTotalHint':
    'Total is 0, so approving this receipt will not record a project expense.',

  // Decide Receipt Modal
  'teamwork.materials.decide.title': 'Decide material receipt',
  'teamwork.materials.decide.humanApprovalNotice':
    'Human financial approval: only project managers can approve or reject receipts. Decided receipts are locked immediately.',
  'teamwork.materials.decide.approveTab': 'Approve',
  'teamwork.materials.decide.rejectTab': 'Reject',
  'teamwork.materials.decide.recordExpenseLabel':
    'Atomically record project expense for this delivery',
  'teamwork.materials.decide.recordExpenseZeroHint':
    'Receipt total is 0, so automatic expense posting is disabled.',
  'teamwork.materials.decide.recordExpenseBoqArchivedHint':
    'Linked BOQ line [{code}] is archived, so automatic expense posting is disabled. You can still approve without creating an expense.',
  'teamwork.materials.decide.incurredOnLabel': 'Expense incurred date (YYYY-MM-DD)',
  'teamwork.materials.decide.billableLabel': 'Expense is billable to client',
  'teamwork.materials.decide.rejectHint':
    'Rejected receipts do not add to approved material spend and do not create project expenses.',
  'teamwork.materials.decide.notesLabel': 'Approval notes / Rejection reason (optional)',
  'teamwork.materials.decide.notesPlaceholder': 'Add acceptance basis or rejection reason...',
  'teamwork.materials.decide.confirmApproveBtn': 'Confirm approval',
  'teamwork.materials.decide.confirmRejectBtn': 'Confirm rejection',
  'teamwork.materials.decide.confirmAlertTitle': 'Confirm material receipt decision?',
  'teamwork.materials.decide.confirmAlertApproveBody':
    'Approve "{name}" for {total}? This receipt will be locked immediately.',
  'teamwork.materials.decide.confirmAlertRejectBody':
    'Reject "{name}"? This receipt will be locked and no expense will be posted.',
  'teamwork.materials.decide.confirmAlertProceed': 'Confirm',

  // Feedbacks & Errors
  'teamwork.materials.feedback.created': 'Created material delivery receipt.',
  'teamwork.materials.feedback.createdBatch': 'Created {count} material delivery receipts.',
  'teamwork.materials.feedback.updated': 'Updated material delivery receipt.',
  'teamwork.materials.feedback.deleted': 'Deleted material delivery receipt.',
  'teamwork.materials.feedback.approved': 'Approved material delivery receipt.',
  'teamwork.materials.feedback.approvedWithExpense':
    'Approved material delivery receipt and recorded project expense.',
  'teamwork.materials.feedback.rejected': 'Rejected material delivery receipt.',
  'teamwork.materials.error.generic': 'Could not load or update material receipts. Try again.',
  'teamwork.materials.error.loadMoreFailed': 'Could not load more material receipts. Try again.',
  'teamwork.materials.error.staleReceipt':
    'This receipt was updated elsewhere. Tap "Reload latest" and review before saving.',
  'teamwork.materials.error.receiptLocked':
    'This receipt is already approved or rejected and cannot be edited, decided, or deleted.',
  'teamwork.materials.error.boqArchived':
    'The linked BOQ line is archived, so linking it or posting an automatic expense is blocked.',
  'teamwork.materials.error.materialNameRequired': 'Enter a material name for line #{num}.',
  'teamwork.materials.error.unitRequired': 'Enter a unit for line #{num}.',
  'teamwork.materials.error.quantityInvalid':
    'Quantity on line #{num} must be positive (up to 4 decimals; avoid ambiguous forms like 1.000).',
  'teamwork.materials.error.unitCostInvalid':
    'Unit cost on line #{num} must be non-negative and match the currency.',
  'teamwork.materials.error.totalOverflow': 'Total amount on line #{num} exceeds the allowed limit.',
  'teamwork.materials.error.dateInvalid': 'Date must be a valid YYYY-MM-DD value.',

  // Click-Only @Vy Material Audit Advisor
  'teamwork.materials.vy.heading': 'Material Waste & BOQ Audit with {gm}',
  'teamwork.materials.vy.subtitle':
    'Runs strictly on tap. Cross-checks BOQ variance, price spikes, duplicate deliveries, and site log photos.',
  'teamwork.materials.vy.scopeAll': 'All receipts',
  'teamwork.materials.vy.scopeSelected': 'Selected receipt',
  'teamwork.materials.vy.runBtn': 'Audit materials with {gm}',
  'teamwork.materials.vy.refreshBtn': 'Re-run audit with {gm}',
  'teamwork.materials.vy.running': 'Auditing material receipts...',
  'teamwork.materials.vy.idleHint':
    'Not run yet. Tap the button above to have {gm} audit waste and over-budget risks (never runs automatically on open).',
  'teamwork.materials.vy.badgeAi': 'AI ({gm})',
  'teamwork.materials.vy.badgeDeterministic': 'Deterministic checks',
  'teamwork.materials.vy.humanApprovalNotice':
    'Proposals from {gm} are advisory only and require human approval. Applying a proposal only creates a verification task or audit note and never approves receipts or posts expenses.',
  'teamwork.materials.vy.aiState.off': 'AI is off. Showing deterministic audit results.',
  'teamwork.materials.vy.aiState.paused': 'AI is paused. Showing deterministic audit results.',
  'teamwork.materials.vy.aiState.budget': 'AI budget reached. Showing deterministic audit results.',
  'teamwork.materials.vy.aiState.forbidden': 'AI not permitted. Showing deterministic audit results.',
  'teamwork.materials.vy.aiState.busy': 'AI is busy. Showing deterministic audit results.',
  'teamwork.materials.vy.aiState.refused': 'AI refused the request. Showing deterministic audit results.',
  'teamwork.materials.vy.aiState.unavailable': 'AI is unavailable. Showing deterministic audit results.',
  'teamwork.materials.vy.statsLine':
    'Scanned {receipts} receipts · {pending} pending · {critical} critical · {warn} warnings',
  'teamwork.materials.vy.statsMoneyLine': 'Pending: {pending} · Approved: {approved}',
  'teamwork.materials.vy.highlightsHeading': 'Key highlights',
  'teamwork.materials.vy.findingsHeading': 'Audit findings ({count})',
  'teamwork.materials.vy.findingsEmpty': 'No risk findings detected in the scanned scope.',
  'teamwork.materials.vy.severity.critical': 'Critical',
  'teamwork.materials.vy.severity.warn': 'Warning',
  'teamwork.materials.vy.severity.info': 'Info',
  'teamwork.materials.vy.priority.high': 'High priority',
  'teamwork.materials.vy.priority.medium': 'Medium priority',
  'teamwork.materials.vy.priority.low': 'Low priority',
  'teamwork.materials.vy.kind.create_verification_task': 'Field verification task',
  'teamwork.materials.vy.kind.create_audit_note': 'Internal audit note',
  'teamwork.materials.vy.flag.NO_RECEIPTS': 'No material receipts',
  'teamwork.materials.vy.flag.NO_PENDING_RECEIPTS': 'No pending receipts',
  'teamwork.materials.vy.flag.BOQ_OVER_BUDGET': 'BOQ over budget',
  'teamwork.materials.vy.flag.BOQ_NEAR_BUDGET': 'BOQ near budget',
  'teamwork.materials.vy.flag.BOQ_LINE_ARCHIVED': 'BOQ line archived',
  'teamwork.materials.vy.flag.BOQ_UNALLOCATED': 'No BOQ line linked',
  'teamwork.materials.vy.flag.MISSING_SITE_LOG': 'Missing site log',
  'teamwork.materials.vy.flag.DRAFT_SITE_LOG': 'Draft site log',
  'teamwork.materials.vy.flag.SITE_LOG_NO_PHOTOS': 'Site log has no photos',
  'teamwork.materials.vy.flag.DUPLICATE_RECEIPT_NUMBER': 'Duplicate receipt number',
  'teamwork.materials.vy.flag.POTENTIAL_DUPLICATE_DELIVERY': 'Potential duplicate delivery',
  'teamwork.materials.vy.flag.UNIT_PRICE_SPIKE': 'Unit price spike',
  'teamwork.materials.vy.flag.ZERO_TOTAL_RECEIPT': 'Zero total receipt',
  'teamwork.materials.vy.flag.STALE_SUBMITTED_RECEIPT': 'Stale pending receipt',
  'teamwork.materials.vy.flag.INCOMPLETE_RECEIPT_REFERENCE': 'Missing receipt # / supplier',
  'teamwork.materials.vy.checklistHeading': 'Site / supplier clarification checklist (draft)',
  'teamwork.materials.vy.copyChecklistBtn': 'Copy clarification checklist',
  'teamwork.materials.vy.copiedChecklistToast': 'Copied clarification checklist to clipboard.',
  'teamwork.materials.vy.copyChecklistFailed': 'Could not copy checklist. Try again.',
  'teamwork.materials.vy.checklistNoAutoSend':
    'This draft is for manual copy and review only; the app never sends messages automatically.',
  'teamwork.materials.vy.proposalsHeading': 'Audit proposals ({count})',
  'teamwork.materials.vy.proposalsEmpty': 'No new audit proposals.',
  'teamwork.materials.vy.applyTaskBtn': 'Apply (create verification task)',
  'teamwork.materials.vy.applyNoteBtn': 'Apply (create audit note)',
  'teamwork.materials.vy.proposalAppliedBadge': 'Proposal applied',
  'teamwork.materials.vy.applyConfirmTitle': 'Apply audit proposal from {gm}?',
  'teamwork.materials.vy.applyConfirmTaskBody':
    'Create verification task "{title}" in this project? This does not approve receipts or post expenses.',
  'teamwork.materials.vy.applyConfirmNoteBody':
    'Create audit note "{title}" in this project? This does not approve receipts or post expenses.',
  'teamwork.materials.vy.applyConfirmProceed': 'Confirm create',
  'teamwork.materials.vy.proposalAppliedTaskFeedback':
    'Created verification task from {gm} proposal.',
  'teamwork.materials.vy.proposalAppliedNoteFeedback':
    'Created audit note from {gm} proposal.',
  'teamwork.materials.vy.archivedApplyDisabled':
    'This project is archived, so proposals cannot be applied.',
};

export const MATERIALS_MESSAGES_VI = vi;
export const MATERIALS_MESSAGES_EN = en;
