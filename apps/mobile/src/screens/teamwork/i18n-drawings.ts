// SPDX-License-Identifier: AGPL-3.0-only
// Bilingual Vietnamese (default, full diacritics, zero uppercase VI) and English strings
// for Mobile Project Drawing Revision Viewer, Offline Field Upload Queue & Click-Only @Vy IFC Advisor (Wave 45A S1, #13132).

export const DRAWINGS_MESSAGES_VI = {
  'teamwork.drawings.openButton': 'Bản vẽ & IFC',
  'teamwork.drawings.triggerA11y': 'Mở sổ bản vẽ và phiên bản IFC của dự án {name}',
  'teamwork.drawings.title': 'Sổ bản vẽ & phiên bản IFC',
  'teamwork.drawings.backToProject': 'Quay lại dự án',
  'teamwork.drawings.backToList': 'Danh sách bản vẽ',
  'teamwork.drawings.refresh': 'Làm mới',
  'teamwork.drawings.loading': 'Đang tải sổ bản vẽ...',
  'teamwork.drawings.loadingDetail': 'Đang tải chi tiết bản vẽ...',
  'teamwork.drawings.offlineBanner':
    'Đang ngoại tuyến. Đang hiển thị bản vẽ đã lưu lúc {time}. Thao tác tạo bản vẽ và tải phiên bản nháp sẽ vào hàng đợi để đồng bộ khi có mạng.',
  'teamwork.drawings.viewerBanner':
    'Chế độ chỉ đọc: bạn có thể xem bản vẽ, lịch sử phiên bản và mở tệp, nhưng chỉ quản lý dự án mới được tạo bản vẽ, tải phiên bản mới hoặc duyệt IFC.',
  'teamwork.drawings.archivedProjectBanner':
    'Dự án đã lưu trữ nên sổ bản vẽ đang ở chế độ chỉ đọc.',
  'teamwork.drawings.templateProjectBanner':
    'Dự án mẫu nên không thể chỉnh sửa sổ bản vẽ trực tiếp trên điện thoại.',
  'teamwork.drawings.mfaTitle': 'Cần xác thực bước hai (MFA)',
  'teamwork.drawings.mfaBody':
    'Xác thực lại để xem đầy đủ tệp bản vẽ hoặc thực hiện thao tác quản trị bản vẽ.',
  'teamwork.drawings.mfaButton': 'Xác thực ngay',
  'teamwork.drawings.retryConnection': 'Thử kết nối lại',
  'teamwork.drawings.newDrawingButton': 'Thêm bản vẽ mới',
  'teamwork.drawings.emptyTitle': 'Chưa có bản vẽ nào',
  'teamwork.drawings.emptyBody':
    'Thêm mã bản vẽ đầu tiên (ví dụ A-101, S-201) để theo dõi phiên bản và phê duyệt bản thi công chính thức (IFC).',
  'teamwork.drawings.emptyFilteredTitle': 'Không có bản vẽ phù hợp bộ lọc',
  'teamwork.drawings.emptyFilteredBody': 'Thử bỏ lọc bộ môn, trạng thái IFC hoặc từ khóa tìm kiếm.',
  'teamwork.drawings.resetFilters': 'Xóa bộ lọc',

  // KPI Summary
  'teamwork.drawings.kpi.active': 'Đang hoạt động',
  'teamwork.drawings.kpi.approvedIfc': 'Đã duyệt IFC',
  'teamwork.drawings.kpi.missingIfc': 'Chưa có IFC',
  'teamwork.drawings.kpi.inReview': 'Chờ duyệt',
  'teamwork.drawings.kpi.portalVisible': 'Hiện trên Cổng khách',
  'teamwork.drawings.kpi.archived': 'Đã lưu trữ',

  // Search & Filters
  'teamwork.drawings.searchPlaceholder': 'Tìm mã bản vẽ, tiêu đề hoặc bản IFC...',
  'teamwork.drawings.filter.readinessLabel': 'Trạng thái IFC',
  'teamwork.drawings.filter.readiness.all': 'Tất cả',
  'teamwork.drawings.filter.readiness.approved_ifc': 'Đã duyệt IFC',
  'teamwork.drawings.filter.readiness.needs_ifc': 'Chưa có IFC',
  'teamwork.drawings.filter.readiness.in_review': 'Đang chờ duyệt',
  'teamwork.drawings.filter.readiness.portal_visible': 'Cổng khách hàng',
  'teamwork.drawings.filter.disciplineLabel': 'Bộ môn',
  'teamwork.drawings.filter.discipline.all': 'Mọi bộ môn',
  'teamwork.drawings.filter.statusLabel': 'Phạm vi',
  'teamwork.drawings.filter.status.active': 'Đang dùng',
  'teamwork.drawings.filter.status.archived': 'Lưu trữ',

  // Disciplines
  'teamwork.drawings.discipline.architectural': 'Kiến trúc',
  'teamwork.drawings.discipline.structural': 'Kết cấu',
  'teamwork.drawings.discipline.mep': 'Cơ điện (MEP)',
  'teamwork.drawings.discipline.interior': 'Nội thất',
  'teamwork.drawings.discipline.civil': 'Hạ tầng',
  'teamwork.drawings.discipline.shop_drawing': 'Bản vẽ thi công',
  'teamwork.drawings.discipline.other': 'Khác',

  // Safety & Status Badges
  'teamwork.drawings.status.active': 'Đang dùng',
  'teamwork.drawings.status.archived': 'Đã lưu trữ',
  'teamwork.drawings.revStatus.draft': 'Bản nháp',
  'teamwork.drawings.revStatus.in_review': 'Đang chờ duyệt',
  'teamwork.drawings.revStatus.approved_ifc': 'Đã duyệt IFC',
  'teamwork.drawings.revStatus.superseded': 'Đã bị thay thế - Không thi công',
  'teamwork.drawings.badge.ifcReady': 'IFC chính thức: {code}',
  'teamwork.drawings.badge.noIfc': 'Chưa có bản IFC',
  'teamwork.drawings.badge.newerPending': 'Có bản mới chờ duyệt: {code}',
  'teamwork.drawings.badge.portalLatestOnly': 'Cổng khách: chỉ bản IFC mới nhất',
  'teamwork.drawings.badge.revisionCount': '{count} phiên bản',

  // Detail & Safety Banners
  'teamwork.drawings.detail.sheetMeta': 'Khổ giấy: {sheet} · Tỷ lệ: {scale}',
  'teamwork.drawings.detail.currentIfcTitle': 'Bản thi công chính thức (IFC)',
  'teamwork.drawings.detail.currentIfcBody':
    'Phiên bản {code} đã được duyệt thi công ngày {date}. Thi công ngoài công trường chỉ sử dụng bản này.',
  'teamwork.drawings.detail.noIfcTitle': 'Chưa có bản IFC được duyệt',
  'teamwork.drawings.detail.noIfcBody':
    'Cảnh báo an toàn: bản vẽ này chưa có phiên bản IFC chính thức. Không sử dụng bản nháp hoặc bản đang duyệt để thi công.',
  'teamwork.drawings.detail.supersededWarningTitle': 'Cảnh báo: phiên bản đã bị thay thế',
  'teamwork.drawings.detail.supersededWarningBody':
    'Phiên bản {code} đã hết hiệu lực và không được dùng để thi công. Hãy chuyển sang bản IFC mới nhất.',
  'teamwork.drawings.detail.draftWarningTitle': 'Phiên bản chưa duyệt IFC',
  'teamwork.drawings.detail.draftWarningBody':
    'Phiên bản {code} đang ở trạng thái {status}. Chỉ dùng để rà soát nội bộ, không dùng để thi công.',
  'teamwork.drawings.detail.jumpToIfc': 'Xem bản IFC chính thức',
  'teamwork.drawings.detail.portalCardTitle': 'Chia sẻ Cổng khách hàng (chỉ bản IFC mới nhất)',
  'teamwork.drawings.detail.portalCardBody':
    'Khách hàng chỉ nhìn thấy phiên bản IFC mới nhất ({code}). Mọi bản nháp, bản chờ duyệt và bản đã bị thay thế đều bị ẩn hoàn toàn.',
  'teamwork.drawings.detail.portalCopyLink': 'Sao chép liên kết Cổng khách',
  'teamwork.drawings.detail.portalShareLink': 'Chia sẻ liên kết Cổng khách',
  'teamwork.drawings.detail.portalOpenSheet': 'Quản lý liên kết Cổng khách',
  'teamwork.drawings.detail.portalCopied': 'Đã sao chép liên kết Cổng khách hàng.',
  'teamwork.drawings.detail.portalNoLink':
    'Chưa có liên kết Cổng khách đang hoạt động cho dự án này. Hãy mở quản lý liên kết để tạo mới.',
  'teamwork.drawings.detail.portalError': 'Chưa lấy được liên kết Cổng khách hàng. Hãy thử lại.',
  'teamwork.drawings.detail.portalToggleOn': 'Đang hiện trên Cổng khách',
  'teamwork.drawings.detail.portalToggleOff': 'Ẩn khỏi Cổng khách',
  'teamwork.drawings.detail.editDrawing': 'Sửa thông tin',
  'teamwork.drawings.detail.archiveDrawing': 'Lưu trữ bản vẽ',
  'teamwork.drawings.detail.restoreDrawing': 'Khôi phục bản vẽ',
  'teamwork.drawings.detail.deleteDrawing': 'Xóa bản vẽ',
  'teamwork.drawings.detail.deleteDrawingBlocked':
    'Bản vẽ đã có phiên bản IFC hoặc đã thay thế nên không thể xóa, chỉ có thể lưu trữ.',
  'teamwork.drawings.detail.uploadRevision': 'Tải phiên bản mới',

  // Preview & File Open
  'teamwork.drawings.preview.title': 'Xem tệp phiên bản {code}',
  'teamwork.drawings.preview.loading': 'Đang tải tệp đã xác thực...',
  'teamwork.drawings.preview.loadButton': 'Tải xem trước',
  'teamwork.drawings.preview.fullscreen': 'Phóng to toàn màn hình',
  'teamwork.drawings.preview.closeFullscreen': 'Đóng',
  'teamwork.drawings.preview.pdfReady':
    'Tệp PDF đã được xác thực an toàn ({size}). Mở trên Ludy Web để xem đa trang và tải xuống.',
  'teamwork.drawings.preview.openWeb': 'Mở tệp trên Ludy Web',
  'teamwork.drawings.preview.openWebError': 'Không mở được trình duyệt ngoài cho bản vẽ này.',
  'teamwork.drawings.preview.offlineUnavailable':
    'Cần kết nối mạng để tải tệp bản vẽ gốc từ máy chủ.',
  'teamwork.drawings.preview.error': 'Không tải được tệp xem trước của phiên bản này.',

  // Revision Timeline
  'teamwork.drawings.revisions.title': 'Lịch sử phiên bản ({count})',
  'teamwork.drawings.revisions.empty':
    'Chưa có phiên bản tệp nào. Tải bản vẽ PDF hoặc ảnh chụp bản vẽ đầu tiên để bắt đầu.',
  'teamwork.drawings.revisions.inspect': 'Xem bản này',
  'teamwork.drawings.revisions.inspecting': 'Đang xem',
  'teamwork.drawings.revisions.approveIfc': 'Duyệt IFC',
  'teamwork.drawings.revisions.supersede': 'Đánh dấu thay thế',
  'teamwork.drawings.revisions.delete': 'Xóa bản nháp',
  'teamwork.drawings.revisions.approvedAt': 'Duyệt IFC lúc {date}',
  'teamwork.drawings.revisions.supersededAt': 'Đã thay thế lúc {date}',
  'teamwork.drawings.revisions.changeSummaryLabel': 'Thay đổi: {text}',
  'teamwork.drawings.revisions.reviewNoteLabel': 'Ghi chú duyệt: {text}',

  // Create / Edit Drawing Modal
  'teamwork.drawings.form.createTitle': 'Thêm bản vẽ mới',
  'teamwork.drawings.form.editTitle': 'Cập nhật thông tin bản vẽ',
  'teamwork.drawings.form.numberLabel': 'Mã bản vẽ *',
  'teamwork.drawings.form.numberPlaceholder': 'Ví dụ: A-101, S-201, MEP-01',
  'teamwork.drawings.form.numberHint':
    'Chỉ dùng chữ Latin không dấu, số và ký tự _ . : / + = , - (không có khoảng trắng).',
  'teamwork.drawings.form.titleLabel': 'Tên bản vẽ *',
  'teamwork.drawings.form.titlePlaceholder': 'Ví dụ: Mặt bằng kiến trúc tầng 1',
  'teamwork.drawings.form.disciplineLabel': 'Bộ môn',
  'teamwork.drawings.form.sheetSizeLabel': 'Khổ giấy',
  'teamwork.drawings.form.sheetSizePlaceholder': 'Ví dụ: A1, A3',
  'teamwork.drawings.form.scaleLabel': 'Tỷ lệ',
  'teamwork.drawings.form.scalePlaceholder': 'Ví dụ: 1:100',
  'teamwork.drawings.form.descriptionLabel': 'Mô tả / ghi chú phạm vi',
  'teamwork.drawings.form.descriptionPlaceholder': 'Ghi chú khu vực áp dụng hoặc yêu cầu thi công...',
  'teamwork.drawings.form.portalVisibleLabel': 'Hiển thị trên Cổng khách hàng (chỉ bản IFC mới nhất)',
  'teamwork.drawings.form.saveCreate': 'Tạo bản vẽ',
  'teamwork.drawings.form.saveCreateOffline': 'Lưu vào hàng đợi ngoại tuyến',
  'teamwork.drawings.form.saveEdit': 'Lưu thay đổi',
  'teamwork.drawings.form.cancel': 'Hủy',
  'teamwork.drawings.form.invalidCode':
    'Mã bản vẽ không hợp lệ. Chỉ dùng chữ Latin, số và _ . : / + = , - và không có khoảng trắng.',
  'teamwork.drawings.form.invalidTitle': 'Vui lòng nhập tên bản vẽ (tối đa 200 ký tự).',
  'teamwork.drawings.form.createdOnline': 'Đã tạo bản vẽ {code}.',
  'teamwork.drawings.form.createdQueued':
    'Đã lưu bản vẽ {code} vào hàng đợi ngoại tuyến. Hệ thống sẽ tự đồng bộ khi có mạng.',
  'teamwork.drawings.form.updatedOnline': 'Đã cập nhật bản vẽ {code}.',

  // Upload Revision Modal
  'teamwork.drawings.upload.title': 'Tải phiên bản mới cho {code}',
  'teamwork.drawings.upload.revCodeLabel': 'Mã phiên bản *',
  'teamwork.drawings.upload.revCodePlaceholder': 'Ví dụ: REV-A, REV-B, REV-01',
  'teamwork.drawings.upload.statusLabel': 'Trạng thái khởi tạo',
  'teamwork.drawings.upload.statusDraft': 'Bản nháp (Draft)',
  'teamwork.drawings.upload.statusInReview': 'Gửi rà soát (Chờ duyệt)',
  'teamwork.drawings.upload.changeSummaryLabel': 'Tóm tắt thay đổi',
  'teamwork.drawings.upload.changeSummaryPlaceholder': 'Nêu rõ điểm chỉnh sửa so với bản trước...',
  'teamwork.drawings.upload.reviewNoteLabel': 'Ghi chú rà soát',
  'teamwork.drawings.upload.reviewNotePlaceholder': 'Ghi chú cho kỹ sư trưởng hoặc chủ đầu tư...',
  'teamwork.drawings.upload.pickCamera': 'Chụp ảnh bản vẽ',
  'teamwork.drawings.upload.pickLibrary': 'Chọn ảnh / tệp từ máy',
  'teamwork.drawings.upload.selectedFile': 'Tệp đã chọn: {name} ({size})',
  'teamwork.drawings.upload.fileHint': 'Hỗ trợ PDF, PNG, JPEG, WebP tối đa 25 MB.',
  'teamwork.drawings.upload.submitOnline': 'Tải phiên bản lên',
  'teamwork.drawings.upload.submitOffline': 'Xếp hàng đợi tải ngoại tuyến',
  'teamwork.drawings.upload.invalidCode':
    'Mã phiên bản không hợp lệ. Chỉ dùng chữ Latin, số và _ . : / + = , - (tối đa 32 ký tự).',
  'teamwork.drawings.upload.missingFile': 'Vui lòng chụp ảnh hoặc chọn tệp bản vẽ trước khi tải lên.',
  'teamwork.drawings.upload.invalidFile':
    'Tệp không hợp lệ. Chỉ chấp nhận PDF, PNG, JPEG hoặc WebP tối đa 25 MB (không chấp nhận SVG/HTML).',
  'teamwork.drawings.upload.successOnline': 'Đã tải phiên bản {code} thành công.',
  'teamwork.drawings.upload.successQueued':
    'Đã xếp phiên bản {code} vào hàng đợi tải ngoại tuyến. Sẽ tự đồng bộ khi có mạng.',
  'teamwork.drawings.upload.duplicateQueued':
    'Phiên bản {code} đã có sẵn trong hàng đợi ngoại tuyến.',
  'teamwork.drawings.upload.pickerUnavailable':
    'Thiết bị này chưa bật trình chọn ảnh/PDF cục bộ. Bạn có thể mở Ludy Web để tải tệp phiên bản lên ngay.',
  'teamwork.drawings.cache.partialNotice':
    'Bộ nhớ ngoại tuyến chỉ lưu tạm {shown}/{total} bản vẽ gần nhất để đảm bảo an toàn dung lượng. Kết nối mạng để xem đầy đủ.',
  'teamwork.drawings.list.truncatedOnline':
    'Đang hiện {shown}/{total} bản vẽ gần nhất (lọc IFC chỉ xét nhóm đã tải). Dùng tìm kiếm, phạm vi, bộ môn hoặc Cổng khách để tra cứu máy chủ.',

  // Approve IFC & Supersede Confirmation
  'teamwork.drawings.approveIfc.title': 'Xác nhận phê duyệt bản thi công chính thức (IFC)',
  'teamwork.drawings.approveIfc.body':
    'Phê duyệt phiên bản {revCode} của bản vẽ {drawingCode} làm bản IFC chính thức. Phiên bản IFC sẽ được khóa bất biến và mọi bản IFC trước đó sẽ tự động chuyển sang trạng thái Đã bị thay thế.',
  'teamwork.drawings.approveIfc.noteLabel': 'Ghi chú phê duyệt IFC (không bắt buộc)',
  'teamwork.drawings.approveIfc.notePlaceholder': 'Ví dụ: Đã kiểm tra khớp kết cấu và MEP...',
  'teamwork.drawings.approveIfc.confirm': 'Xác nhận duyệt IFC',
  'teamwork.drawings.approveIfc.confirmOffline': 'Xếp hàng đợi duyệt IFC',
  'teamwork.drawings.approveIfc.success': 'Đã phê duyệt {revCode} làm bản IFC chính thức.',
  'teamwork.drawings.approveIfc.queued':
    'Đã lưu thao tác duyệt IFC cho {revCode} vào hàng đợi ngoại tuyến.',
  'teamwork.drawings.supersede.title': 'Đánh dấu phiên bản đã bị thay thế?',
  'teamwork.drawings.supersede.body':
    'Phiên bản {revCode} sẽ bị đánh dấu là Đã bị thay thế - Không thi công. Thao tác này không thể hoàn tác.',
  'teamwork.drawings.supersede.confirm': 'Đánh dấu thay thế',
  'teamwork.drawings.supersede.success': 'Đã đánh dấu {revCode} là bản đã bị thay thế.',
  'teamwork.drawings.supersede.queued':
    'Đã xếp thao tác đánh dấu thay thế cho {revCode} vào hàng đợi ngoại tuyến.',
  'teamwork.drawings.archive.confirmTitle': 'Lưu trữ bản vẽ {code}?',
  'teamwork.drawings.archive.confirmBody':
    'Bản vẽ lưu trữ sẽ bị khóa tải thêm phiên bản và ẩn khỏi danh sách đang dùng.',
  'teamwork.drawings.archive.success': 'Đã lưu trữ bản vẽ {code}.',
  'teamwork.drawings.restore.success': 'Đã khôi phục bản vẽ {code}.',
  'teamwork.drawings.delete.confirmTitle': 'Xóa vĩnh viễn bản vẽ {code}?',
  'teamwork.drawings.delete.confirmBody':
    'Chỉ bản vẽ chưa có phiên bản IFC hoặc bản thay thế mới có thể xóa. Thao tác này không thể hoàn tác.',
  'teamwork.drawings.delete.success': 'Đã xóa bản vẽ {code}.',
  'teamwork.drawings.deleteRev.confirmTitle': 'Xóa phiên bản nháp {revCode}?',
  'teamwork.drawings.deleteRev.confirmBody':
    'Tệp phiên bản nháp này sẽ bị xóa vĩnh viễn.',
  'teamwork.drawings.deleteRev.success': 'Đã xóa phiên bản {revCode}.',

  // Offline Queue
  'teamwork.drawings.queue.title': 'Hàng đợi đồng bộ bản vẽ ({count})',
  'teamwork.drawings.queue.syncNow': 'Đồng bộ ngay',
  'teamwork.drawings.queue.syncing': 'Đang đồng bộ...',
  'teamwork.drawings.queue.retry': 'Thử lại',
  'teamwork.drawings.queue.discard': 'Hủy bỏ',
  'teamwork.drawings.queue.kindDrawing': 'Tạo bản vẽ {code}',
  'teamwork.drawings.queue.kindRevision': 'Tải phiên bản {revCode} ({drawingCode})',
  'teamwork.drawings.queue.kindApproveIfc': 'Duyệt IFC {revCode} ({drawingCode})',
  'teamwork.drawings.queue.kindSupersede': 'Đánh dấu thay thế {revCode} ({drawingCode})',
  'teamwork.drawings.queue.statusPending': 'Chờ đồng bộ',
  'teamwork.drawings.queue.statusUploading': 'Đang gửi lên máy chủ...',
  'teamwork.drawings.queue.statusFailed': 'Cần kiểm tra',
  'teamwork.drawings.queue.statusOutcomeUnknown':
    'Không rõ máy chủ đã nhận chưa. Nhấn Thử lại (khóa trùng lặp an toàn) hoặc Hủy bỏ.',
  'teamwork.drawings.queue.idempotencyExpired':
    'Quá hạn khóa chống trùng lặp (6 ngày) và chưa rõ máy chủ đã nhận chưa. Hãy kiểm tra trên máy chủ rồi nhấn Hủy bỏ.',
  'teamwork.drawings.queue.syncedBanner': 'Đã đồng bộ {count} mục bản vẽ lên máy chủ.',
  'teamwork.drawings.queue.stillPendingBanner':
    'Còn {count} mục trong hàng đợi bản vẽ chưa đồng bộ.',
  'teamwork.drawings.account.disconnectWarn':
    'Có {count} thao tác/phiên bản bản vẽ ngoại tuyến chưa đồng bộ sẽ bị xóa vĩnh viễn nếu ngắt kết nối thiết bị.',

  // @Vy IFC Readiness Advisor (click-only, metered, gm)
  'teamwork.drawings.advisor.title': '{gm} · Rà soát sẵn sàng IFC',
  'teamwork.drawings.advisor.subtitle':
    'Chỉ chạy khi bạn bấm nút. Kiểm tra thiếu bản IFC theo bộ môn, bản chờ duyệt và rủi ro thi công sai phiên bản. Không tự động duyệt hay sửa bản vẽ.',
  'teamwork.drawings.advisor.scopeAll': 'Toàn bộ dự án',
  'teamwork.drawings.advisor.scopeSelected': 'Bản vẽ đang chọn ({code})',
  'teamwork.drawings.advisor.runButton': 'Nhờ {gm} rà soát IFC',
  'teamwork.drawings.advisor.rerunButton': 'Chạy lại rà soát với {gm}',
  'teamwork.drawings.advisor.running': '{gm} đang kiểm tra sổ bản vẽ...',
  'teamwork.drawings.advisor.humanOnlyNote':
    'Đề xuất từ {gm} chỉ để tham khảo. Con người luôn trực tiếp xác nhận khi phê duyệt IFC hoặc phát hành ra công trường.',
  'teamwork.drawings.advisor.verdict.ready': 'Sẵn sàng thi công (IFC đầy đủ)',
  'teamwork.drawings.advisor.verdict.attention': 'Cần lưu ý trước khi thi công',
  'teamwork.drawings.advisor.verdict.critical': 'Rủi ro cao - thiếu bản IFC',
  'teamwork.drawings.advisor.mode.ai': '{gm} AI + Kiểm tra dữ liệu thật',
  'teamwork.drawings.advisor.mode.deterministic_fallback': 'Kiểm tra tự động (không dùng AI)',
  'teamwork.drawings.advisor.aiState.ai_off':
    'AI đang tắt trong tổ chức. Đang hiển thị kết quả rà soát từ dữ liệu bản vẽ thực tế.',
  'teamwork.drawings.advisor.aiState.ai_paused':
    'AI đang tạm dừng. Đang hiển thị kết quả rà soát tự động từ dữ liệu bản vẽ.',
  'teamwork.drawings.advisor.aiState.budget_exhausted':
    'Đã hết hạn mức AI tháng này (HTTP 402). Các tính năng quản lý bản vẽ cốt lõi vẫn hoạt động bình thường.',
  'teamwork.drawings.advisor.aiState.busy':
    '{gm} đang bận xử lý yêu cầu khác. Vui lòng chờ giây lát rồi bấm chạy lại.',
  'teamwork.drawings.advisor.aiState.provider_unavailable':
    'Dịch vụ AI tạm gián đoạn. Đang hiển thị kết quả rà soát từ dữ liệu bản vẽ thực tế.',
  'teamwork.drawings.advisor.aiState.provider_refused':
    'AI từ chối phản hồi nội dung này. Đang hiển thị kết quả rà soát chuẩn hóa.',
  'teamwork.drawings.advisor.coverageTitle': 'Độ phủ IFC theo bộ môn',
  'teamwork.drawings.advisor.coverageItem': '{discipline}: {ifc}/{total} IFC',
  'teamwork.drawings.advisor.highlightsTitle': 'Điểm nổi bật',
  'teamwork.drawings.advisor.findingsTitle': 'Vấn đề cần xử lý ({count})',
  'teamwork.drawings.advisor.recommendationsTitle': 'Đề xuất hành động ({count})',
  'teamwork.drawings.advisor.focusDrawing': 'Mở bản vẽ {code}',
  'teamwork.drawings.advisor.checklistTitle': 'Danh sách kiểm tra trước khi phát hành IFC',
  'teamwork.drawings.advisor.copyChecklist': 'Sao chép checklist',
  'teamwork.drawings.advisor.checklistCopied': 'Đã sao chép checklist rà soát IFC.',
  'teamwork.drawings.advisor.offlineBlocked':
    'Cần có kết nối mạng để nhờ {gm} rà soát sổ bản vẽ.',
  'teamwork.drawings.advisor.errorGeneric':
    'Chưa chạy được rà soát với {gm}. Vui lòng thử lại.',
  'teamwork.drawings.advisor.severity.high': 'Cao',
  'teamwork.drawings.advisor.severity.medium': 'Trung bình',
  'teamwork.drawings.advisor.severity.low': 'Thấp',
  'teamwork.drawings.advisor.findingSeverity.critical': 'Nghiêm trọng',
  'teamwork.drawings.advisor.findingSeverity.warn': 'Cảnh báo',
  'teamwork.drawings.advisor.findingSeverity.info': 'Thông tin',

  // Errors
  'teamwork.drawings.error.queueFull':
    'Hàng đợi ngoại tuyến đã đầy. Hãy đồng bộ hoặc hủy bớt mục cũ rồi thử lại.',
  'teamwork.drawings.error.actionDuplicateQueued':
    'Thao tác này đã có sẵn trong hàng đợi ngoại tuyến.',
  'teamwork.drawings.error.stale':
    'Bản vẽ vừa được người khác cập nhật. Hãy làm mới rồi thử lại.',
  'teamwork.drawings.error.ifcChanged':
    'Bản vẽ đã có phiên bản IFC mới hơn trên máy chủ. Hãy hủy mục này, làm mới bản vẽ và kiểm tra lại trước khi phê duyệt.',
  'teamwork.drawings.error.numberTaken':
    'Mã bản vẽ này đã tồn tại trong dự án. Hãy chọn mã khác.',
  'teamwork.drawings.error.archived':
    'Bản vẽ đã lưu trữ nên không thể thực hiện thao tác này.',
  'teamwork.drawings.error.hasImmutableRevisions':
    'Bản vẽ đã có phiên bản IFC hoặc bản thay thế nên không thể xóa.',
  'teamwork.drawings.error.revisionCodeTaken':
    'Mã phiên bản này đã tồn tại trên bản vẽ. Hãy chọn mã phiên bản mới.',
  'teamwork.drawings.error.revisionImmutable':
    'Phiên bản đã duyệt IFC hoặc đã thay thế là bất biến, không thể xóa.',
  'teamwork.drawings.error.revisionLimit':
    'Bản vẽ đã đạt giới hạn tối đa 100 phiên bản.',
  'teamwork.drawings.error.alreadySuperseded':
    'Phiên bản này đã được đánh dấu thay thế trước đó.',
  'teamwork.drawings.error.unsupportedFile':
    'Định dạng tệp không được hỗ trợ. Chỉ chấp nhận PDF, PNG, JPEG hoặc WebP.',
  'teamwork.drawings.error.fileTooLarge': 'Tệp vượt quá giới hạn 25 MB.',
  'teamwork.drawings.error.invalidFile':
    'Không đọc được tệp trên thiết bị. Hãy hủy mục này và chọn lại tệp để tải lên.',
  'teamwork.drawings.error.rateLimited':
    'Quá nhiều yêu cầu trong thời gian ngắn. Vui lòng chờ giây lát rồi thử lại.',
  'teamwork.drawings.error.forbidden': 'Bạn không có quyền thực hiện thao tác bản vẽ này.',
  'teamwork.drawings.error.notFound': 'Không tìm thấy bản vẽ hoặc dự án này.',
  'teamwork.drawings.error.moduleDisabled': 'Mô-đun Dự án chưa được bật cho tổ chức này.',
  'teamwork.drawings.error.offline': 'Không thể kết nối máy chủ. Kiểm tra mạng rồi thử lại.',
  'teamwork.drawings.error.generic': 'Thao tác bản vẽ chưa hoàn tất. Hãy thử lại.',
} as const;

export type DrawingsMessageKey = keyof typeof DRAWINGS_MESSAGES_VI;

export const DRAWINGS_MESSAGES_EN: Record<DrawingsMessageKey, string> = {
  'teamwork.drawings.openButton': 'Drawings & IFC',
  'teamwork.drawings.triggerA11y': 'Open drawings and IFC revisions for {name}',
  'teamwork.drawings.title': 'Drawing Register & IFC',
  'teamwork.drawings.backToProject': 'Back to project',
  'teamwork.drawings.backToList': 'All drawings',
  'teamwork.drawings.refresh': 'Refresh',
  'teamwork.drawings.loading': 'Loading drawing register...',
  'teamwork.drawings.loadingDetail': 'Loading drawing details...',
  'teamwork.drawings.offlineBanner':
    'Offline mode. Showing cached drawings saved at {time}. New drawings and draft revisions will be queued for sync when back online.',
  'teamwork.drawings.viewerBanner':
    'Read-only access: you can view drawings, revision history, and files, while only project managers can create drawings, upload revisions, or approve IFC.',
  'teamwork.drawings.archivedProjectBanner':
    'This project is archived, so the drawing register is read-only.',
  'teamwork.drawings.templateProjectBanner':
    'This project is a template and cannot be edited from the mobile drawing register.',
  'teamwork.drawings.mfaTitle': 'Two-factor verification required',
  'teamwork.drawings.mfaBody':
    'Complete step-up verification to open restricted drawing files or run drawing actions.',
  'teamwork.drawings.mfaButton': 'Verify now',
  'teamwork.drawings.retryConnection': 'Retry connection',
  'teamwork.drawings.newDrawingButton': 'Add drawing sheet',
  'teamwork.drawings.emptyTitle': 'No drawings yet',
  'teamwork.drawings.emptyBody':
    'Add your first drawing sheet (e.g. A-101, S-201) to track revisions and approve Issued-for-Construction (IFC) sheets.',
  'teamwork.drawings.emptyFilteredTitle': 'No drawings match the current filters',
  'teamwork.drawings.emptyFilteredBody': 'Try clearing the discipline, IFC readiness, or search filter.',
  'teamwork.drawings.resetFilters': 'Reset filters',

  // KPI Summary
  'teamwork.drawings.kpi.active': 'Active',
  'teamwork.drawings.kpi.approvedIfc': 'Approved IFC',
  'teamwork.drawings.kpi.missingIfc': 'Missing IFC',
  'teamwork.drawings.kpi.inReview': 'In review',
  'teamwork.drawings.kpi.portalVisible': 'Portal visible',
  'teamwork.drawings.kpi.archived': 'Archived',

  // Search & Filters
  'teamwork.drawings.searchPlaceholder': 'Search drawing number, title, or IFC code...',
  'teamwork.drawings.filter.readinessLabel': 'IFC readiness',
  'teamwork.drawings.filter.readiness.all': 'All',
  'teamwork.drawings.filter.readiness.approved_ifc': 'Approved IFC',
  'teamwork.drawings.filter.readiness.needs_ifc': 'Missing IFC',
  'teamwork.drawings.filter.readiness.in_review': 'In review',
  'teamwork.drawings.filter.readiness.portal_visible': 'Client portal',
  'teamwork.drawings.filter.disciplineLabel': 'Discipline',
  'teamwork.drawings.filter.discipline.all': 'All disciplines',
  'teamwork.drawings.filter.statusLabel': 'Scope',
  'teamwork.drawings.filter.status.active': 'Active',
  'teamwork.drawings.filter.status.archived': 'Archived',

  // Disciplines
  'teamwork.drawings.discipline.architectural': 'Architectural',
  'teamwork.drawings.discipline.structural': 'Structural',
  'teamwork.drawings.discipline.mep': 'MEP',
  'teamwork.drawings.discipline.interior': 'Interior',
  'teamwork.drawings.discipline.civil': 'Civil',
  'teamwork.drawings.discipline.shop_drawing': 'Shop drawing',
  'teamwork.drawings.discipline.other': 'Other',

  // Safety & Status Badges
  'teamwork.drawings.status.active': 'Active',
  'teamwork.drawings.status.archived': 'Archived',
  'teamwork.drawings.revStatus.draft': 'Draft',
  'teamwork.drawings.revStatus.in_review': 'In review',
  'teamwork.drawings.revStatus.approved_ifc': 'Approved IFC',
  'teamwork.drawings.revStatus.superseded': 'Superseded - Do not build',
  'teamwork.drawings.badge.ifcReady': 'Official IFC: {code}',
  'teamwork.drawings.badge.noIfc': 'No IFC yet',
  'teamwork.drawings.badge.newerPending': 'Newer pending: {code}',
  'teamwork.drawings.badge.portalLatestOnly': 'Client portal: latest IFC only',
  'teamwork.drawings.badge.revisionCount': '{count} revisions',

  // Detail & Safety Banners
  'teamwork.drawings.detail.sheetMeta': 'Sheet: {sheet} · Scale: {scale}',
  'teamwork.drawings.detail.currentIfcTitle': 'Issued for Construction (IFC)',
  'teamwork.drawings.detail.currentIfcBody':
    'Revision {code} was approved for construction on {date}. Build on site only from this revision.',
  'teamwork.drawings.detail.noIfcTitle': 'No Approved IFC revision yet',
  'teamwork.drawings.detail.noIfcBody':
    'Safety warning: this sheet does not have an Approved IFC revision yet. Do NOT build from draft or in-review files.',
  'teamwork.drawings.detail.supersededWarningTitle': 'Warning: Superseded revision',
  'teamwork.drawings.detail.supersededWarningBody':
    'Revision {code} is superseded and MUST NOT be used for construction. Switch to the current Approved IFC sheet.',
  'teamwork.drawings.detail.draftWarningTitle': 'Not approved for construction',
  'teamwork.drawings.detail.draftWarningBody':
    'Revision {code} is currently {status}. Use for internal review only, not for field construction.',
  'teamwork.drawings.detail.jumpToIfc': 'Jump to official IFC',
  'teamwork.drawings.detail.portalCardTitle': 'Client Portal sharing (latest IFC only)',
  'teamwork.drawings.detail.portalCardBody':
    'Clients only see the latest Approved IFC revision ({code}). Drafts, in-review files, and superseded sheets are never exposed.',
  'teamwork.drawings.detail.portalCopyLink': 'Copy Client Portal link',
  'teamwork.drawings.detail.portalShareLink': 'Share Client Portal link',
  'teamwork.drawings.detail.portalOpenSheet': 'Manage Client Portal links',
  'teamwork.drawings.detail.portalCopied': 'Client Portal link copied.',
  'teamwork.drawings.detail.portalNoLink':
    'No active Client Portal link exists for this project yet. Open link management to create one.',
  'teamwork.drawings.detail.portalError': 'Could not load Client Portal link. Please try again.',
  'teamwork.drawings.detail.portalToggleOn': 'Visible on Client Portal',
  'teamwork.drawings.detail.portalToggleOff': 'Hidden from Client Portal',
  'teamwork.drawings.detail.editDrawing': 'Edit details',
  'teamwork.drawings.detail.archiveDrawing': 'Archive drawing',
  'teamwork.drawings.detail.restoreDrawing': 'Restore drawing',
  'teamwork.drawings.detail.deleteDrawing': 'Delete drawing',
  'teamwork.drawings.detail.deleteDrawingBlocked':
    'Drawings with approved IFC or superseded revisions cannot be deleted; archive them instead.',
  'teamwork.drawings.detail.uploadRevision': 'Upload new revision',

  // Preview & File Open
  'teamwork.drawings.preview.title': 'Revision {code} file preview',
  'teamwork.drawings.preview.loading': 'Loading authenticated file...',
  'teamwork.drawings.preview.loadButton': 'Load preview',
  'teamwork.drawings.preview.fullscreen': 'View fullscreen',
  'teamwork.drawings.preview.closeFullscreen': 'Close',
  'teamwork.drawings.preview.pdfReady':
    'PDF verified safely ({size}). Open in Ludy Web for multi-page viewing and download.',
  'teamwork.drawings.preview.openWeb': 'Open file in Ludy Web',
  'teamwork.drawings.preview.openWebError': 'Could not open external browser for this drawing.',
  'teamwork.drawings.preview.offlineUnavailable':
    'Connect to the network to load the original drawing file from the server.',
  'teamwork.drawings.preview.error': 'Could not load the preview for this revision.',

  // Revision Timeline
  'teamwork.drawings.revisions.title': 'Revision history ({count})',
  'teamwork.drawings.revisions.empty':
    'No file revisions yet. Upload the first PDF or drawing photo to get started.',
  'teamwork.drawings.revisions.inspect': 'Inspect',
  'teamwork.drawings.revisions.inspecting': 'Inspecting',
  'teamwork.drawings.revisions.approveIfc': 'Approve IFC',
  'teamwork.drawings.revisions.supersede': 'Mark superseded',
  'teamwork.drawings.revisions.delete': 'Delete draft',
  'teamwork.drawings.revisions.approvedAt': 'IFC approved {date}',
  'teamwork.drawings.revisions.supersededAt': 'Superseded {date}',
  'teamwork.drawings.revisions.changeSummaryLabel': 'Changes: {text}',
  'teamwork.drawings.revisions.reviewNoteLabel': 'Review note: {text}',

  // Create / Edit Drawing Modal
  'teamwork.drawings.form.createTitle': 'Add drawing sheet',
  'teamwork.drawings.form.editTitle': 'Edit drawing sheet',
  'teamwork.drawings.form.numberLabel': 'Drawing number *',
  'teamwork.drawings.form.numberPlaceholder': 'e.g. A-101, S-201, MEP-01',
  'teamwork.drawings.form.numberHint':
    'ASCII letters, digits, and _ . : / + = , - only (no spaces).',
  'teamwork.drawings.form.titleLabel': 'Drawing title *',
  'teamwork.drawings.form.titlePlaceholder': 'e.g. Level 1 Architectural Floor Plan',
  'teamwork.drawings.form.disciplineLabel': 'Discipline',
  'teamwork.drawings.form.sheetSizeLabel': 'Sheet size',
  'teamwork.drawings.form.sheetSizePlaceholder': 'e.g. A1, A3',
  'teamwork.drawings.form.scaleLabel': 'Scale',
  'teamwork.drawings.form.scalePlaceholder': 'e.g. 1:100',
  'teamwork.drawings.form.descriptionLabel': 'Scope notes',
  'teamwork.drawings.form.descriptionPlaceholder': 'Area covered or construction notes...',
  'teamwork.drawings.form.portalVisibleLabel': 'Show on Client Portal (latest Approved IFC only)',
  'teamwork.drawings.form.saveCreate': 'Create drawing',
  'teamwork.drawings.form.saveCreateOffline': 'Queue offline',
  'teamwork.drawings.form.saveEdit': 'Save changes',
  'teamwork.drawings.form.cancel': 'Cancel',
  'teamwork.drawings.form.invalidCode':
    'Invalid drawing number. Use ASCII letters, digits, and _ . : / + = , - with no spaces.',
  'teamwork.drawings.form.invalidTitle': 'Enter a drawing title (max 200 characters).',
  'teamwork.drawings.form.createdOnline': 'Created drawing {code}.',
  'teamwork.drawings.form.createdQueued':
    'Queued drawing {code} offline. It will sync automatically when back online.',
  'teamwork.drawings.form.updatedOnline': 'Updated drawing {code}.',

  // Upload Revision Modal
  'teamwork.drawings.upload.title': 'Upload revision for {code}',
  'teamwork.drawings.upload.revCodeLabel': 'Revision code *',
  'teamwork.drawings.upload.revCodePlaceholder': 'e.g. REV-A, REV-B, REV-01',
  'teamwork.drawings.upload.statusLabel': 'Initial status',
  'teamwork.drawings.upload.statusDraft': 'Draft',
  'teamwork.drawings.upload.statusInReview': 'Submit for review',
  'teamwork.drawings.upload.changeSummaryLabel': 'Change summary',
  'teamwork.drawings.upload.changeSummaryPlaceholder': 'Describe what changed from the prior revision...',
  'teamwork.drawings.upload.reviewNoteLabel': 'Review note',
  'teamwork.drawings.upload.reviewNotePlaceholder': 'Note for the lead engineer or reviewer...',
  'teamwork.drawings.upload.pickCamera': 'Take photo',
  'teamwork.drawings.upload.pickLibrary': 'Choose image / file',
  'teamwork.drawings.upload.selectedFile': 'Selected file: {name} ({size})',
  'teamwork.drawings.upload.fileHint': 'Supports PDF, PNG, JPEG, WebP up to 25 MB.',
  'teamwork.drawings.upload.submitOnline': 'Upload revision',
  'teamwork.drawings.upload.submitOffline': 'Queue revision upload offline',
  'teamwork.drawings.upload.invalidCode':
    'Invalid revision code. Use ASCII letters, digits, and _ . : / + = , - (max 32 characters).',
  'teamwork.drawings.upload.missingFile': 'Take a photo or choose a drawing file before uploading.',
  'teamwork.drawings.upload.invalidFile':
    'Invalid file. Only PDF, PNG, JPEG, or WebP up to 25 MB are allowed (SVG/HTML blocked).',
  'teamwork.drawings.upload.successOnline': 'Uploaded revision {code}.',
  'teamwork.drawings.upload.successQueued':
    'Queued revision {code} offline. It will upload automatically when back online.',
  'teamwork.drawings.upload.duplicateQueued':
    'Revision {code} is already queued offline.',
  'teamwork.drawings.upload.pickerUnavailable':
    'Local photo/PDF picking is not yet enabled on this device build. Open Ludy Web to upload a revision file now.',
  'teamwork.drawings.cache.partialNotice':
    'Offline storage kept the most recent {shown}/{total} drawings within encrypted storage limits. Connect online to view the full register.',
  'teamwork.drawings.list.truncatedOnline':
    'Showing {shown}/{total} recent drawings (IFC filters apply to loaded rows). Use search, scope, discipline, or Portal to query server.',

  // Approve IFC & Supersede Confirmation
  'teamwork.drawings.approveIfc.title': 'Confirm Issued-for-Construction (IFC) Approval',
  'teamwork.drawings.approveIfc.body':
    'Approve revision {revCode} of {drawingCode} as the official IFC sheet. Approved IFC revisions are immutable and any previous IFC revision will automatically be marked Superseded.',
  'teamwork.drawings.approveIfc.noteLabel': 'IFC approval note (optional)',
  'teamwork.drawings.approveIfc.notePlaceholder': 'e.g. Checked architectural and MEP coordination...',
  'teamwork.drawings.approveIfc.confirm': 'Confirm IFC approval',
  'teamwork.drawings.approveIfc.confirmOffline': 'Queue IFC approval offline',
  'teamwork.drawings.approveIfc.success': 'Approved {revCode} as the official IFC revision.',
  'teamwork.drawings.approveIfc.queued': 'Queued IFC approval for {revCode} offline.',
  'teamwork.drawings.supersede.title': 'Mark revision as superseded?',
  'teamwork.drawings.supersede.body':
    'Revision {revCode} will be permanently marked Superseded - Do not build. This cannot be undone.',
  'teamwork.drawings.supersede.confirm': 'Mark superseded',
  'teamwork.drawings.supersede.success': 'Marked {revCode} as superseded.',
  'teamwork.drawings.supersede.queued': 'Queued supersede action for {revCode} offline.',
  'teamwork.drawings.archive.confirmTitle': 'Archive drawing {code}?',
  'teamwork.drawings.archive.confirmBody':
    'Archived drawings cannot receive new revisions and move out of the active register.',
  'teamwork.drawings.archive.success': 'Archived drawing {code}.',
  'teamwork.drawings.restore.success': 'Restored drawing {code}.',
  'teamwork.drawings.delete.confirmTitle': 'Permanently delete drawing {code}?',
  'teamwork.drawings.delete.confirmBody':
    'Only drawings without approved IFC or superseded revisions can be deleted. This cannot be undone.',
  'teamwork.drawings.delete.success': 'Deleted drawing {code}.',
  'teamwork.drawings.deleteRev.confirmTitle': 'Delete draft revision {revCode}?',
  'teamwork.drawings.deleteRev.confirmBody': 'This draft revision file will be permanently deleted.',
  'teamwork.drawings.deleteRev.success': 'Deleted revision {revCode}.',

  // Offline Queue
  'teamwork.drawings.queue.title': 'Offline drawings queue ({count})',
  'teamwork.drawings.queue.syncNow': 'Sync now',
  'teamwork.drawings.queue.syncing': 'Syncing...',
  'teamwork.drawings.queue.retry': 'Retry',
  'teamwork.drawings.queue.discard': 'Discard',
  'teamwork.drawings.queue.kindDrawing': 'Create drawing {code}',
  'teamwork.drawings.queue.kindRevision': 'Upload {revCode} ({drawingCode})',
  'teamwork.drawings.queue.kindApproveIfc': 'Approve IFC {revCode} ({drawingCode})',
  'teamwork.drawings.queue.kindSupersede': 'Supersede {revCode} ({drawingCode})',
  'teamwork.drawings.queue.statusPending': 'Pending sync',
  'teamwork.drawings.queue.statusUploading': 'Uploading...',
  'teamwork.drawings.queue.statusFailed': 'Needs attention',
  'teamwork.drawings.queue.statusOutcomeUnknown':
    'Server status unknown. Tap Retry (safe idempotent replay) or Discard.',
  'teamwork.drawings.queue.idempotencyExpired':
    'Idempotency window (6 days) expired with unknown server status. Check the drawing on the server, then tap Discard.',
  'teamwork.drawings.queue.syncedBanner': 'Synced {count} queued drawing items.',
  'teamwork.drawings.queue.stillPendingBanner': '{count} drawing items still pending sync.',
  'teamwork.drawings.account.disconnectWarn':
    '{count} unsynced offline drawing actions/revisions will be permanently discarded if you disconnect this device.',

  // @Vy IFC Readiness Advisor (click-only, metered, gm)
  'teamwork.drawings.advisor.title': '{gm} · IFC Readiness Review',
  'teamwork.drawings.advisor.subtitle':
    'Click-only check for missing IFC sheets by discipline, pending reviews, and construction version risks. Never auto-approves or modifies drawings.',
  'teamwork.drawings.advisor.scopeAll': 'Whole project',
  'teamwork.drawings.advisor.scopeSelected': 'Selected drawing ({code})',
  'teamwork.drawings.advisor.runButton': 'Ask {gm} to review IFC',
  'teamwork.drawings.advisor.rerunButton': 'Re-run review with {gm}',
  'teamwork.drawings.advisor.running': '{gm} is reviewing the drawing register...',
  'teamwork.drawings.advisor.humanOnlyNote':
    '{gm} output is advisory only. A human always confirms IFC approvals and construction releases.',
  'teamwork.drawings.advisor.verdict.ready': 'IFC ready for construction',
  'teamwork.drawings.advisor.verdict.attention': 'Needs attention before release',
  'teamwork.drawings.advisor.verdict.critical': 'High risk - missing IFC sheets',
  'teamwork.drawings.advisor.mode.ai': '{gm} AI + Verified register data',
  'teamwork.drawings.advisor.mode.deterministic_fallback': 'Deterministic check (AI off)',
  'teamwork.drawings.advisor.aiState.ai_off':
    'AI is off for this organization. Showing verified deterministic findings from the drawing register.',
  'teamwork.drawings.advisor.aiState.ai_paused':
    'AI is paused. Showing verified deterministic findings from the drawing register.',
  'teamwork.drawings.advisor.aiState.budget_exhausted':
    'Monthly AI budget reached (HTTP 402). Core drawing management continues to work normally.',
  'teamwork.drawings.advisor.aiState.busy':
    '{gm} is busy with another request. Wait a moment and tap to retry.',
  'teamwork.drawings.advisor.aiState.provider_unavailable':
    'AI service temporarily unavailable. Showing verified deterministic findings.',
  'teamwork.drawings.advisor.aiState.provider_refused':
    'AI declined this request. Showing verified deterministic findings.',
  'teamwork.drawings.advisor.coverageTitle': 'IFC coverage by discipline',
  'teamwork.drawings.advisor.coverageItem': '{discipline}: {ifc}/{total} IFC',
  'teamwork.drawings.advisor.highlightsTitle': 'Highlights',
  'teamwork.drawings.advisor.findingsTitle': 'Findings ({count})',
  'teamwork.drawings.advisor.recommendationsTitle': 'Recommended next steps ({count})',
  'teamwork.drawings.advisor.focusDrawing': 'Open {code}',
  'teamwork.drawings.advisor.checklistTitle': 'Pre-release IFC checklist',
  'teamwork.drawings.advisor.copyChecklist': 'Copy checklist',
  'teamwork.drawings.advisor.checklistCopied': 'IFC review checklist copied.',
  'teamwork.drawings.advisor.offlineBlocked':
    'Connect to the network to ask {gm} to review the drawing register.',
  'teamwork.drawings.advisor.errorGeneric': 'Could not run {gm} review. Please try again.',
  'teamwork.drawings.advisor.severity.high': 'High',
  'teamwork.drawings.advisor.severity.medium': 'Medium',
  'teamwork.drawings.advisor.severity.low': 'Low',
  'teamwork.drawings.advisor.findingSeverity.critical': 'Critical',
  'teamwork.drawings.advisor.findingSeverity.warn': 'Warning',
  'teamwork.drawings.advisor.findingSeverity.info': 'Info',

  // Errors
  'teamwork.drawings.error.queueFull':
    'The offline queue is full. Sync or discard older items and try again.',
  'teamwork.drawings.error.actionDuplicateQueued':
    'This action is already queued offline.',
  'teamwork.drawings.error.stale':
    'This drawing was updated by someone else. Refresh and try again.',
  'teamwork.drawings.error.ifcChanged':
    'A newer IFC revision was approved on the server. Discard this queued action, refresh the drawing, and review before approving.',
  'teamwork.drawings.error.numberTaken':
    'That drawing number already exists in this project. Choose another number.',
  'teamwork.drawings.error.archived': 'This drawing is archived and cannot be modified.',
  'teamwork.drawings.error.hasImmutableRevisions':
    'Drawings with approved IFC or superseded revisions cannot be deleted.',
  'teamwork.drawings.error.revisionCodeTaken':
    'That revision code already exists on this drawing. Choose a new code.',
  'teamwork.drawings.error.revisionImmutable':
    'Approved IFC and superseded revisions are immutable and cannot be deleted.',
  'teamwork.drawings.error.revisionLimit':
    'This drawing has reached the maximum of 100 revisions.',
  'teamwork.drawings.error.alreadySuperseded':
    'This revision has already been marked superseded.',
  'teamwork.drawings.error.unsupportedFile':
    'Unsupported file format. Only PDF, PNG, JPEG, or WebP are allowed.',
  'teamwork.drawings.error.fileTooLarge': 'File exceeds the 25 MB limit.',
  'teamwork.drawings.error.invalidFile':
    'Could not read the local file on this device. Discard this item and pick the file again.',
  'teamwork.drawings.error.rateLimited':
    'Too many requests in a short time. Wait a moment and try again.',
  'teamwork.drawings.error.forbidden': 'You do not have permission for this drawing action.',
  'teamwork.drawings.error.notFound': 'Drawing or project was not found.',
  'teamwork.drawings.error.moduleDisabled': 'The Projects module is not enabled for this organization.',
  'teamwork.drawings.error.offline': 'Unable to reach the server. Check your network and try again.',
  'teamwork.drawings.error.generic': 'Drawing action did not complete. Please try again.',
};
