// SPDX-License-Identifier: AGPL-3.0-only
// Vietnamese (default) and English strings for Mobile Visual Deliverable Proofing (Wave 39A Slice 1, issue #12299).
// Uses {gm} placeholder for the lead coworker; zero hardcoded coworker names, zero em/en dashes.

export const PROOFS_MESSAGES_VI = {
  'teamwork.proofs.trigger': 'Duyệt bản mẫu',
  'teamwork.proofs.triggerA11y': 'Mở danh sách bản mẫu cần duyệt của dự án {name}',
  'teamwork.proofs.title': 'Duyệt bản mẫu',
  'teamwork.proofs.back': 'Quay lại dự án',
  'teamwork.proofs.backToList': 'Quay lại danh sách bản mẫu',
  'teamwork.proofs.aiOffHint':
    'Toàn bộ luồng xem bản mẫu, ghim góp ý và phê duyệt nội bộ hoạt động đầy đủ khi tắt AI.',
  'teamwork.proofs.offlineBanner':
    'Đang ngoại tuyến (đồng bộ lúc {time}). Bạn có thể xem dữ liệu bản mẫu đã lưu; mọi thao tác tạo, tải tệp, ghim và phê duyệt đang tạm khóa.',
  'teamwork.proofs.offlineWriteBlocked':
    'Không thể thực hiện thao tác ghi khi đang ngoại tuyến hoặc ở chế độ chỉ đọc.',
  'teamwork.proofs.moduleOff': 'Tính năng Dự án đang tắt cho tổ chức này.',
  'teamwork.proofs.mfaTitle': 'Cần xác thực hai lớp (MFA)',
  'teamwork.proofs.mfaBody': 'Xác thực lại để xem hoặc cập nhật bản mẫu dự án.',
  'teamwork.proofs.mfaButton': 'Xác thực MFA',
  'teamwork.proofs.retry': 'Thử lại',
  'teamwork.proofs.loadError': 'Không thể tải danh sách bản mẫu. Vui lòng thử lại.',
  'teamwork.proofs.detailLoadError': 'Không thể tải chi tiết bản mẫu. Vui lòng thử lại.',
  'teamwork.proofs.detailOfflineUnavailable':
    'Chi tiết phiên bản và ghim của bản mẫu này chưa được lưu để xem ngoại tuyến. Kết nối mạng để tải dữ liệu đầy đủ.',
  'teamwork.proofs.cachedHint': 'Cập nhật lúc {time}',

  // Summary strip
  'teamwork.proofs.summary.inReview': 'Chờ duyệt: {count}',
  'teamwork.proofs.summary.changesRequested': 'Cần sửa: {count}',
  'teamwork.proofs.summary.approved': 'Đã duyệt: {count}',
  'teamwork.proofs.summary.openPins': 'Ghim mở: {count}',

  // Filters
  'teamwork.proofs.filter.statusAll': 'Tất cả ({count})',
  'teamwork.proofs.filter.draft': 'Nháp ({count})',
  'teamwork.proofs.filter.inReview': 'Chờ duyệt ({count})',
  'teamwork.proofs.filter.changesRequested': 'Cần sửa ({count})',
  'teamwork.proofs.filter.approved': 'Đã duyệt ({count})',
  'teamwork.proofs.filter.archived': 'Lưu trữ ({count})',
  'teamwork.proofs.filter.kindAll': 'Mọi loại',
  'teamwork.proofs.includeArchived': 'Hiển thị bản mẫu đã lưu trữ',

  // Status & kind labels
  'teamwork.proofs.status.draft': 'Bản nháp',
  'teamwork.proofs.status.in_review': 'Chờ duyệt',
  'teamwork.proofs.status.changes_requested': 'Yêu cầu sửa',
  'teamwork.proofs.status.approved': 'Đã phê duyệt',
  'teamwork.proofs.status.archived': 'Đã lưu trữ',

  'teamwork.proofs.kind.design': 'Thiết kế',
  'teamwork.proofs.kind.document': 'Tài liệu',
  'teamwork.proofs.kind.video_frame': 'Khung hình video',
  'teamwork.proofs.kind.cad': 'Bản vẽ CAD',
  'teamwork.proofs.kind.other': 'Khác',

  // List & cards
  'teamwork.proofs.emptyTitle': 'Chưa có bản mẫu nào',
  'teamwork.proofs.emptyBody':
    'Tạo bản mẫu đầu tiên để tải tệp PNG, JPEG, WebP hoặc PDF và ghi nhận ghim góp ý trực tiếp.',
  'teamwork.proofs.emptyFilteredTitle': 'Không có bản mẫu phù hợp bộ lọc',
  'teamwork.proofs.emptyFilteredBody': 'Thử đổi bộ lọc trạng thái hoặc loại sản phẩm bàn giao.',
  'teamwork.proofs.cardMeta': 'Phiên bản v{rev} · {openPins} ghim mở / {totalPins} tổng ghim',
  'teamwork.proofs.cardNoRevision': 'Chưa có phiên bản tệp · {openPins} ghim mở',
  'teamwork.proofs.portalVisibleBadge': 'Hiển thị cổng khách hàng',
  'teamwork.proofs.taintedBadge': 'Có góp ý khách hàng (chưa xác thực)',
  'teamwork.proofs.openProofA11y': 'Mở chi tiết bản mẫu {code} {title}',

  // Create / Edit / Archive (manager-gated)
  'teamwork.proofs.create.open': '+ Tạo bản mẫu',
  'teamwork.proofs.create.openA11y': 'Mở biểu mẫu tạo bản mẫu mới',
  'teamwork.proofs.create.title': 'Tạo bản mẫu mới',
  'teamwork.proofs.create.submit': 'Lưu bản mẫu',
  'teamwork.proofs.create.submitting': 'Đang tạo...',
  'teamwork.proofs.create.cancel': 'Hủy',
  'teamwork.proofs.create.success': 'Đã tạo bản mẫu {code}.',
  'teamwork.proofs.form.titleLabel': 'Tiêu đề bản mẫu',
  'teamwork.proofs.form.titlePlaceholder': 'Ví dụ: Poster khai trương chi nhánh Quận 1',
  'teamwork.proofs.form.titleRequired': 'Vui lòng nhập tiêu đề bản mẫu.',
  'teamwork.proofs.form.descLabel': 'Mô tả (không bắt buộc)',
  'teamwork.proofs.form.descPlaceholder': 'Ghi chú phạm vi, kích thước hoặc yêu cầu duyệt',
  'teamwork.proofs.form.kindLabel': 'Loại sản phẩm bàn giao',
  'teamwork.proofs.form.portalVisibleLabel': 'Hiển thị trên cổng khách hàng (chỉ chia sẻ khi sẵn sàng)',
  'teamwork.proofs.form.statusLabel': 'Trạng thái duyệt',

  'teamwork.proofs.edit.open': 'Sửa thông tin',
  'teamwork.proofs.edit.submit': 'Cập nhật bản mẫu',
  'teamwork.proofs.edit.submitting': 'Đang cập nhật...',
  'teamwork.proofs.edit.success': 'Đã cập nhật thông tin bản mẫu.',

  'teamwork.proofs.archive.button': 'Lưu trữ bản mẫu',
  'teamwork.proofs.archive.confirmTitle': 'Lưu trữ bản mẫu {code}?',
  'teamwork.proofs.archive.confirmBody':
    'Bản mẫu đã lưu trữ sẽ khóa tải phiên bản mới và không còn hiển thị trong danh sách chờ duyệt.',
  'teamwork.proofs.archive.confirmAction': 'Lưu trữ',
  'teamwork.proofs.archive.success': 'Đã lưu trữ bản mẫu {code}.',

  // Revisions & upload
  'teamwork.proofs.revisions.heading': 'Phiên bản tệp',
  'teamwork.proofs.revisions.empty': 'Chưa có tệp nào được tải lên cho bản mẫu này.',
  'teamwork.proofs.revisions.chip': 'v{no}',
  'teamwork.proofs.revisions.chipA11y': 'Chọn phiên bản v{no}, tệp {filename}',
  'teamwork.proofs.revisions.meta': '{filename} · {size} · {pages} trang',
  'teamwork.proofs.revisions.uploadHeading': 'Tải lên phiên bản mới',
  'teamwork.proofs.revisions.notesPlaceholder': 'Ghi chú thay đổi ở phiên bản này (không bắt buộc)',
  'teamwork.proofs.revisions.pickPhoto': 'Chọn ảnh / tệp',
  'teamwork.proofs.revisions.capturePhoto': 'Chụp ảnh mới',
  'teamwork.proofs.revisions.uploading': 'Đang tải phiên bản...',
  'teamwork.proofs.revisions.uploadSuccess': 'Đã tải lên phiên bản v{no}.',
  'teamwork.proofs.revisions.lockedHint':
    'Bản mẫu đã được phê duyệt hoặc lưu trữ nên không thể tải thêm phiên bản.',
  'teamwork.proofs.revisions.managerOnlyHint': 'Chỉ quản lý dự án mới được tải lên phiên bản mới.',
  'teamwork.proofs.revisions.mediaUnavailable':
    'Thiết bị chưa hỗ trợ chọn hoặc chụp tệp trực tiếp ở bản dựng này.',
  'teamwork.proofs.revisions.permissionDenied': 'Ứng dụng chưa được cấp quyền truy cập camera hoặc thư viện.',
  'teamwork.proofs.revisions.validationUnsupported':
    'Chỉ hỗ trợ tệp PNG, JPEG, WebP hoặc PDF. Tệp SVG, HTML, XML và mã thực thi bị chặn.',
  'teamwork.proofs.revisions.validationTooLarge': 'Tệp vượt quá giới hạn tối đa 25 MB.',
  'teamwork.proofs.revisions.validationEmpty': 'Tệp trống hoặc không hợp lệ.',
  'teamwork.proofs.revisions.validationSource': 'Đường dẫn tệp trên thiết bị không hợp lệ.',

  // Visual preview & canvas
  'teamwork.proofs.preview.heading': 'Xem trước & ghim vị trí',
  'teamwork.proofs.preview.loading': 'Đang tải xem trước có xác thực...',
  'teamwork.proofs.preview.offlineImage':
    'Đang ngoại tuyến. Hình ảnh gốc không lưu trong bộ nhớ đệm; bạn vẫn có thể xem toàn bộ ghim và góp ý bên dưới.',
  'teamwork.proofs.preview.error': 'Không thể tải tệp xem trước. Kiểm tra kết nối và thử lại.',
  'teamwork.proofs.preview.tapHint':
    'Chạm lên ảnh để đặt tọa độ ghim chính xác (tỷ lệ phần trăm 4 chữ số thập phân).',
  'teamwork.proofs.preview.canvasA11y': 'Khung ảnh bản mẫu phiên bản v{no}. Chạm để chọn vị trí ghim.',
  'teamwork.proofs.preview.pinMarkerA11y': 'Ghim số {no} tại vị trí {x} phần trăm, {y} phần trăm',
  'teamwork.proofs.preview.pdfTitle': 'Tài liệu PDF ({pages} trang)',
  'teamwork.proofs.preview.pdfBody':
    'Chọn số trang bên dưới để xem và đặt ghim góp ý an toàn. Có thể mở trên web để xem toàn trang.',
  'teamwork.proofs.preview.pdfPageLabel': 'Trang {page} / {total}',
  'teamwork.proofs.preview.pdfPrev': 'Trang trước',
  'teamwork.proofs.preview.pdfNext': 'Trang sau',
  'teamwork.proofs.preview.openWeb': 'Mở trên web',
  'teamwork.proofs.preview.openWebError': 'Không thể mở liên kết trình duyệt an toàn.',

  // Pins
  'teamwork.proofs.pins.heading': 'Ghim góp ý ({open} mở / {total} tổng)',
  'teamwork.proofs.pins.empty': 'Chưa có ghim góp ý nào ở phiên bản này.',
  'teamwork.proofs.pins.composerHeading': 'Thêm ghim mới trên bản v{no}',
  'teamwork.proofs.pins.coordSummary': 'Tọa độ chọn: X {x}% · Y {y}% · Trang {page}',
  'teamwork.proofs.pins.xLabel': 'Tọa độ X (%)',
  'teamwork.proofs.pins.yLabel': 'Tọa độ Y (%)',
  'teamwork.proofs.pins.bodyPlaceholder': 'Nhập nội dung cần chỉnh sửa tại vị trí này...',
  'teamwork.proofs.pins.bodyRequired': 'Vui lòng nhập nội dung ghim góp ý.',
  'teamwork.proofs.pins.coordInvalid': 'Tọa độ X và Y phải nằm trong khoảng 0 đến 100.',
  'teamwork.proofs.pins.submit': 'Đặt ghim',
  'teamwork.proofs.pins.submitting': 'Đang lưu ghim...',
  'teamwork.proofs.pins.createSuccess': 'Đã thêm ghim #{no}.',
  'teamwork.proofs.pins.clientBadge': 'Góp ý khách hàng (chưa xác thực)',
  'teamwork.proofs.pins.memberBadge': 'Nội bộ',
  'teamwork.proofs.pins.statusOpen': 'Đang mở',
  'teamwork.proofs.pins.statusResolved': 'Đã xử lý',
  'teamwork.proofs.pins.coordMeta': 'v{rev} · Trang {page} · X {x}% · Y {y}%',
  'teamwork.proofs.pins.resolve': 'Đánh dấu đã xử lý',
  'teamwork.proofs.pins.reopen': 'Mở lại ghim',
  'teamwork.proofs.pins.resolveSuccess': 'Đã cập nhật trạng thái ghim #{no}.',
  'teamwork.proofs.pins.convertTask': 'Chuyển thành việc',
  'teamwork.proofs.pins.convertingTask': 'Đang tạo việc...',
  'teamwork.proofs.pins.linkedTaskBadge': 'Đã gắn công việc',
  'teamwork.proofs.pins.convertSuccess': 'Đã tạo và gắn công việc từ ghim #{no}.',

  // Internal decision bar
  'teamwork.proofs.decide.heading': 'Quyết định duyệt nội bộ (bản v{no})',
  'teamwork.proofs.decide.notePlaceholder': 'Ghi chú quyết định (không bắt buộc)',
  'teamwork.proofs.decide.approve': 'Phê duyệt',
  'teamwork.proofs.decide.requestChanges': 'Yêu cầu chỉnh sửa',
  'teamwork.proofs.decide.confirmApproveTitle': 'Phê duyệt bản mẫu {code} (v{no})?',
  'teamwork.proofs.decide.confirmApproveBody':
    'Xác nhận phê duyệt phiên bản v{no}. Sau khi phê duyệt, bản mẫu sẽ khóa tải phiên bản mới.',
  'teamwork.proofs.decide.confirmChangesTitle': 'Yêu cầu chỉnh sửa {code} (v{no})?',
  'teamwork.proofs.decide.confirmChangesBody':
    'Xác nhận chuyển bản mẫu sang trạng thái Yêu cầu sửa để nhóm cập nhật phiên bản tiếp theo.',
  'teamwork.proofs.decide.successApproved': 'Đã phê duyệt bản mẫu {code}.',
  'teamwork.proofs.decide.successChanges': 'Đã ghi nhận yêu cầu chỉnh sửa cho {code}.',
  'teamwork.proofs.decide.banner': 'Quyết định gần nhất: {decision} bởi {actor} ({via})',
  'teamwork.proofs.decide.viaInternal': 'Nội bộ',
  'teamwork.proofs.decide.viaPortal': 'Cổng khách hàng',

  // Click-only @Vy Proof Advisor
  'teamwork.proofs.advisor.heading': 'Cố vấn tổng hợp góp ý @{gm}',
  'teamwork.proofs.advisor.lead':
    'Chỉ chạy khi bạn bấm nút. @{gm} gom nhóm các ghim góp ý, soạn nháp phản hồi khách hàng và đề xuất công việc chỉnh sửa (cần bạn duyệt trước khi tạo).',
  'teamwork.proofs.advisor.trigger': 'Tổng hợp góp ý cùng @{gm}',
  'teamwork.proofs.advisor.triggerA11y': 'Yêu cầu @{gm} tổng hợp ghim góp ý cho bản mẫu này',
  'teamwork.proofs.advisor.running': '@{gm} đang tổng hợp góp ý...',
  'teamwork.proofs.advisor.refresh': 'Chạy lại @{gm}',
  'teamwork.proofs.advisor.modeAi': 'AI (@{gm})',
  'teamwork.proofs.advisor.modeDeterministic': 'Quy tắc xác định (không gọi AI)',
  'teamwork.proofs.advisor.taintedNotice':
    'Đề xuất từ @{gm} chỉ mang tính tham khảo (tainted). Không tự động gửi khách hàng hay tự tạo công việc.',
  'teamwork.proofs.advisor.stats':
    '{open} ghim mở · {resolved} đã xử lý · {client} từ khách hàng · {unlinked} chưa gắn việc',
  'teamwork.proofs.advisor.clustersHeading': 'Nhóm góp ý đã gom ({count})',
  'teamwork.proofs.advisor.clustersEmpty': 'Chưa có nhóm góp ý nổi bật nào.',
  'teamwork.proofs.advisor.clusterPins': 'Ghim: {pins} · Trang: {pages}',
  'teamwork.proofs.advisor.replyHeading': 'Bản nháp phản hồi khách hàng (chỉ sao chép, không tự gửi)',
  'teamwork.proofs.advisor.copyReply': 'Sao chép bản nháp',
  'teamwork.proofs.advisor.copiedReply': 'Đã sao chép bản nháp phản hồi vào bộ nhớ tạm.',
  'teamwork.proofs.advisor.proposalsHeading': 'Đề xuất công việc chỉnh sửa ({count})',
  'teamwork.proofs.advisor.proposalsEmpty': 'Không có đề xuất công việc mới cần tạo.',
  'teamwork.proofs.advisor.confirmCheckbox':
    'Tôi đã kiểm tra nội dung đề xuất và xác nhận muốn tạo công việc theo dõi.',
  'teamwork.proofs.advisor.applyProposal': 'Xác nhận & tạo việc',
  'teamwork.proofs.advisor.applyingProposal': 'Đang tạo việc...',
  'teamwork.proofs.advisor.appliedBadge': 'Đã tạo việc ({count} ghim)',
  'teamwork.proofs.advisor.applySuccess': 'Đã tạo công việc từ đề xuất và liên kết {count} ghim.',
  'teamwork.proofs.advisor.confirmRequired':
    'Vui lòng tích ô xác nhận của con người trước khi tạo công việc từ đề xuất của @{gm}.',
  'teamwork.proofs.advisor.staleError':
    'Ngữ cảnh tổ chức, dự án hoặc bản mẫu đã thay đổi. Vui lòng chạy lại @{gm} trước khi áp dụng.',
  'teamwork.proofs.advisor.error': 'Không thể chạy cố vấn @{gm} lúc này. Vui lòng thử lại.',

  'teamwork.proofs.advisor.changeKind.minor_fix': 'Sửa nhỏ',
  'teamwork.proofs.advisor.changeKind.revision_request': 'Yêu cầu chỉnh sửa',
  'teamwork.proofs.advisor.changeKind.scope_change': 'Phát sinh phạm vi',
  'teamwork.proofs.advisor.changeKind.clarification': 'Cần làm rõ',

  'teamwork.proofs.advisor.priority.high': 'Ưu tiên cao',
  'teamwork.proofs.advisor.priority.medium': 'Ưu tiên trung bình',
  'teamwork.proofs.advisor.priority.low': 'Ưu tiên thấp',

  'teamwork.proofs.advisor.flag.OPEN_PINS_PENDING': 'Còn ghim đang mở',
  'teamwork.proofs.advisor.flag.NO_OPEN_PINS': 'Không còn ghim mở',
  'teamwork.proofs.advisor.flag.CLIENT_TAINTED_FEEDBACK': 'Có dữ liệu từ khách hàng',
  'teamwork.proofs.advisor.flag.CHANGES_REQUESTED': 'Đang yêu cầu chỉnh sửa',
  'teamwork.proofs.advisor.flag.UNLINKED_OPEN_PINS': 'Có ghim mở chưa gắn việc',
  'teamwork.proofs.advisor.flag.MULTI_REVISION_FEEDBACK': 'Góp ý qua nhiều phiên bản',
  'teamwork.proofs.advisor.flag.SCOPE_CHANGE_SIGNAL': 'Dấu hiệu phát sinh phạm vi',

  // Common errors
  'teamwork.proofs.error.forbidden': 'Bạn không có quyền quản lý bản mẫu này.',
  'teamwork.proofs.error.conflict': 'Bản mẫu đã thay đổi trạng thái hoặc bị khóa. Vui lòng tải lại.',
  'teamwork.proofs.error.generic': 'Thao tác không thành công. Vui lòng thử lại.',
} as const;

export const PROOFS_MESSAGES_EN: Record<keyof typeof PROOFS_MESSAGES_VI, string> = {
  'teamwork.proofs.trigger': 'Visual proofs',
  'teamwork.proofs.triggerA11y': 'Open visual deliverable proofs for project {name}',
  'teamwork.proofs.title': 'Visual proofs',
  'teamwork.proofs.back': 'Back to project',
  'teamwork.proofs.backToList': 'Back to proofs list',
  'teamwork.proofs.aiOffHint':
    'All proof previews, pinned markup comments, and internal approvals work completely with AI off.',
  'teamwork.proofs.offlineBanner':
    'Offline mode (synced at {time}). You can view cached proofs; creating, uploading, pinning, and approving are locked.',
  'teamwork.proofs.offlineWriteBlocked': 'Write actions are unavailable while offline or read-only.',
  'teamwork.proofs.moduleOff': 'Projects module is turned off for this organization.',
  'teamwork.proofs.mfaTitle': 'Two-factor authentication required',
  'teamwork.proofs.mfaBody': 'Verify MFA to view or update project deliverable proofs.',
  'teamwork.proofs.mfaButton': 'Verify MFA',
  'teamwork.proofs.retry': 'Retry',
  'teamwork.proofs.loadError': 'Could not load deliverable proofs. Please try again.',
  'teamwork.proofs.detailLoadError': 'Could not load proof details. Please try again.',
  'teamwork.proofs.detailOfflineUnavailable':
    'Revision and pin details for this proof are not saved for offline viewing. Reconnect to load full details.',
  'teamwork.proofs.cachedHint': 'Updated at {time}',

  'teamwork.proofs.summary.inReview': 'In review: {count}',
  'teamwork.proofs.summary.changesRequested': 'Changes: {count}',
  'teamwork.proofs.summary.approved': 'Approved: {count}',
  'teamwork.proofs.summary.openPins': 'Open pins: {count}',

  'teamwork.proofs.filter.statusAll': 'All ({count})',
  'teamwork.proofs.filter.draft': 'Draft ({count})',
  'teamwork.proofs.filter.inReview': 'In review ({count})',
  'teamwork.proofs.filter.changesRequested': 'Changes ({count})',
  'teamwork.proofs.filter.approved': 'Approved ({count})',
  'teamwork.proofs.filter.archived': 'Archived ({count})',
  'teamwork.proofs.filter.kindAll': 'All kinds',
  'teamwork.proofs.includeArchived': 'Show archived proofs',

  'teamwork.proofs.status.draft': 'Draft',
  'teamwork.proofs.status.in_review': 'In review',
  'teamwork.proofs.status.changes_requested': 'Changes requested',
  'teamwork.proofs.status.approved': 'Approved',
  'teamwork.proofs.status.archived': 'Archived',

  'teamwork.proofs.kind.design': 'Design',
  'teamwork.proofs.kind.document': 'Document',
  'teamwork.proofs.kind.video_frame': 'Video frame',
  'teamwork.proofs.kind.cad': 'CAD drawing',
  'teamwork.proofs.kind.other': 'Other',

  'teamwork.proofs.emptyTitle': 'No proofs yet',
  'teamwork.proofs.emptyBody':
    'Create the first proof to upload PNG, JPEG, WebP, or PDF revisions and collect pinned markup feedback.',
  'teamwork.proofs.emptyFilteredTitle': 'No proofs match the filter',
  'teamwork.proofs.emptyFilteredBody': 'Try switching the status or deliverable kind filter.',
  'teamwork.proofs.cardMeta': 'Revision v{rev} · {openPins} open / {totalPins} total pins',
  'teamwork.proofs.cardNoRevision': 'No revision file yet · {openPins} open pins',
  'teamwork.proofs.portalVisibleBadge': 'Portal visible',
  'teamwork.proofs.taintedBadge': 'Client feedback (tainted)',
  'teamwork.proofs.openProofA11y': 'Open proof details for {code} {title}',

  'teamwork.proofs.create.open': '+ Create proof',
  'teamwork.proofs.create.openA11y': 'Open form to create a new proof',
  'teamwork.proofs.create.title': 'Create new proof',
  'teamwork.proofs.create.submit': 'Save proof',
  'teamwork.proofs.create.submitting': 'Creating...',
  'teamwork.proofs.create.cancel': 'Cancel',
  'teamwork.proofs.create.success': 'Created proof {code}.',
  'teamwork.proofs.form.titleLabel': 'Proof title',
  'teamwork.proofs.form.titlePlaceholder': 'Example: Grand opening poster District 1',
  'teamwork.proofs.form.titleRequired': 'Please enter a proof title.',
  'teamwork.proofs.form.descLabel': 'Description (optional)',
  'teamwork.proofs.form.descPlaceholder': 'Scope notes, dimensions, or review checklist',
  'teamwork.proofs.form.kindLabel': 'Deliverable kind',
  'teamwork.proofs.form.portalVisibleLabel': 'Visible on client portal (only share when ready)',
  'teamwork.proofs.form.statusLabel': 'Review status',

  'teamwork.proofs.edit.open': 'Edit details',
  'teamwork.proofs.edit.submit': 'Update proof',
  'teamwork.proofs.edit.submitting': 'Updating...',
  'teamwork.proofs.edit.success': 'Updated proof details.',

  'teamwork.proofs.archive.button': 'Archive proof',
  'teamwork.proofs.archive.confirmTitle': 'Archive proof {code}?',
  'teamwork.proofs.archive.confirmBody':
    'Archiving locks new revision uploads and removes this proof from active review lists.',
  'teamwork.proofs.archive.confirmAction': 'Archive',
  'teamwork.proofs.archive.success': 'Archived proof {code}.',

  'teamwork.proofs.revisions.heading': 'Revisions',
  'teamwork.proofs.revisions.empty': 'No revision file uploaded for this proof yet.',
  'teamwork.proofs.revisions.chip': 'v{no}',
  'teamwork.proofs.revisions.chipA11y': 'Select revision v{no}, file {filename}',
  'teamwork.proofs.revisions.meta': '{filename} · {size} · {pages} page(s)',
  'teamwork.proofs.revisions.uploadHeading': 'Upload new revision',
  'teamwork.proofs.revisions.notesPlaceholder': 'Revision change notes (optional)',
  'teamwork.proofs.revisions.pickPhoto': 'Choose image / file',
  'teamwork.proofs.revisions.capturePhoto': 'Take photo',
  'teamwork.proofs.revisions.uploading': 'Uploading revision...',
  'teamwork.proofs.revisions.uploadSuccess': 'Uploaded revision v{no}.',
  'teamwork.proofs.revisions.lockedHint':
    'This proof is approved or archived, so new revisions are locked.',
  'teamwork.proofs.revisions.managerOnlyHint': 'Only project managers can upload new revisions.',
  'teamwork.proofs.revisions.mediaUnavailable':
    'Direct file picker or camera is unavailable in this build.',
  'teamwork.proofs.revisions.permissionDenied': 'Camera or library permission was denied.',
  'teamwork.proofs.revisions.validationUnsupported':
    'Only PNG, JPEG, WebP, or PDF files are supported. SVG, HTML, XML, and scripts are blocked.',
  'teamwork.proofs.revisions.validationTooLarge': 'File exceeds the 25 MB maximum limit.',
  'teamwork.proofs.revisions.validationEmpty': 'File is empty or invalid.',
  'teamwork.proofs.revisions.validationSource': 'Device file path is invalid.',

  'teamwork.proofs.preview.heading': 'Preview & pinned markup',
  'teamwork.proofs.preview.loading': 'Loading authenticated preview...',
  'teamwork.proofs.preview.offlineImage':
    'Offline mode. Raw revision media is not cached on disk; all pins and comments remain readable below.',
  'teamwork.proofs.preview.error': 'Could not load revision preview. Check connection and retry.',
  'teamwork.proofs.preview.tapHint':
    'Tap anywhere on the image to place pin coordinates (4-decimal percentage).',
  'teamwork.proofs.preview.canvasA11y': 'Proof image canvas for revision v{no}. Tap to place a pin.',
  'teamwork.proofs.preview.pinMarkerA11y': 'Pin number {no} at {x} percent X, {y} percent Y',
  'teamwork.proofs.preview.pdfTitle': 'PDF document ({pages} pages)',
  'teamwork.proofs.preview.pdfBody':
    'Select a page below to review and place safe markup pins. Open on web to inspect full PDF pages.',
  'teamwork.proofs.preview.pdfPageLabel': 'Page {page} / {total}',
  'teamwork.proofs.preview.pdfPrev': 'Previous page',
  'teamwork.proofs.preview.pdfNext': 'Next page',
  'teamwork.proofs.preview.openWeb': 'Open on web',
  'teamwork.proofs.preview.openWebError': 'Could not open safe browser link.',

  'teamwork.proofs.pins.heading': 'Pinned markup ({open} open / {total} total)',
  'teamwork.proofs.pins.empty': 'No pins on this revision yet.',
  'teamwork.proofs.pins.composerHeading': 'Add pin on v{no}',
  'teamwork.proofs.pins.coordSummary': 'Selected point: X {x}% · Y {y}% · Page {page}',
  'teamwork.proofs.pins.xLabel': 'X coordinate (%)',
  'teamwork.proofs.pins.yLabel': 'Y coordinate (%)',
  'teamwork.proofs.pins.bodyPlaceholder': 'Describe what needs to change at this spot...',
  'teamwork.proofs.pins.bodyRequired': 'Please enter a pin comment.',
  'teamwork.proofs.pins.coordInvalid': 'X and Y coordinates must be between 0 and 100.',
  'teamwork.proofs.pins.submit': 'Place pin',
  'teamwork.proofs.pins.submitting': 'Saving pin...',
  'teamwork.proofs.pins.createSuccess': 'Added pin #{no}.',
  'teamwork.proofs.pins.clientBadge': 'Client feedback (tainted)',
  'teamwork.proofs.pins.memberBadge': 'Internal',
  'teamwork.proofs.pins.statusOpen': 'Open',
  'teamwork.proofs.pins.statusResolved': 'Resolved',
  'teamwork.proofs.pins.coordMeta': 'v{rev} · Page {page} · X {x}% · Y {y}%',
  'teamwork.proofs.pins.resolve': 'Mark resolved',
  'teamwork.proofs.pins.reopen': 'Reopen pin',
  'teamwork.proofs.pins.resolveSuccess': 'Updated status for pin #{no}.',
  'teamwork.proofs.pins.convertTask': 'Convert to task',
  'teamwork.proofs.pins.convertingTask': 'Creating task...',
  'teamwork.proofs.pins.linkedTaskBadge': 'Task linked',
  'teamwork.proofs.pins.convertSuccess': 'Created and linked task from pin #{no}.',

  'teamwork.proofs.decide.heading': 'Internal decision (v{no})',
  'teamwork.proofs.decide.notePlaceholder': 'Decision note (optional)',
  'teamwork.proofs.decide.approve': 'Approve',
  'teamwork.proofs.decide.requestChanges': 'Request changes',
  'teamwork.proofs.decide.confirmApproveTitle': 'Approve proof {code} (v{no})?',
  'teamwork.proofs.decide.confirmApproveBody':
    'Confirm approving revision v{no}. Approved proofs lock further revision uploads.',
  'teamwork.proofs.decide.confirmChangesTitle': 'Request changes for {code} (v{no})?',
  'teamwork.proofs.decide.confirmChangesBody':
    'Confirm moving this proof to Changes Requested so the team uploads an updated revision.',
  'teamwork.proofs.decide.successApproved': 'Approved proof {code}.',
  'teamwork.proofs.decide.successChanges': 'Requested changes for {code}.',
  'teamwork.proofs.decide.banner': 'Latest decision: {decision} by {actor} ({via})',
  'teamwork.proofs.decide.viaInternal': 'Internal',
  'teamwork.proofs.decide.viaPortal': 'Client portal',

  'teamwork.proofs.advisor.heading': '@{gm} Proof Feedback Advisor',
  'teamwork.proofs.advisor.lead':
    'Runs only when you tap. @{gm} groups revision pins, drafts a client reply, and proposes follow-up tasks (human confirmation required).',
  'teamwork.proofs.advisor.trigger': 'Consolidate feedback with @{gm}',
  'teamwork.proofs.advisor.triggerA11y': 'Run @{gm} feedback consolidation for this proof',
  'teamwork.proofs.advisor.running': '@{gm} is consolidating feedback...',
  'teamwork.proofs.advisor.refresh': 'Re-run @{gm}',
  'teamwork.proofs.advisor.modeAi': 'AI (@{gm})',
  'teamwork.proofs.advisor.modeDeterministic': 'Deterministic (AI off)',
  'teamwork.proofs.advisor.taintedNotice':
    '@{gm} output is advisory (tainted). Nothing is sent to clients or created as a task without your confirmation.',
  'teamwork.proofs.advisor.stats':
    '{open} open · {resolved} resolved · {client} client pins · {unlinked} unlinked',
  'teamwork.proofs.advisor.clustersHeading': 'Consolidated clusters ({count})',
  'teamwork.proofs.advisor.clustersEmpty': 'No grouped feedback clusters yet.',
  'teamwork.proofs.advisor.clusterPins': 'Pins: {pins} · Pages: {pages}',
  'teamwork.proofs.advisor.replyHeading': 'Client reply draft (copy only, never auto-sent)',
  'teamwork.proofs.advisor.copyReply': 'Copy reply draft',
  'teamwork.proofs.advisor.copiedReply': 'Copied client reply draft to clipboard.',
  'teamwork.proofs.advisor.proposalsHeading': 'Proposed follow-up tasks ({count})',
  'teamwork.proofs.advisor.proposalsEmpty': 'No new follow-up tasks proposed.',
  'teamwork.proofs.advisor.confirmCheckbox':
    'I have reviewed this proposal and confirm creating the follow-up task.',
  'teamwork.proofs.advisor.applyProposal': 'Confirm & create task',
  'teamwork.proofs.advisor.applyingProposal': 'Creating task...',
  'teamwork.proofs.advisor.appliedBadge': 'Task created ({count} pins)',
  'teamwork.proofs.advisor.applySuccess': 'Created follow-up task and linked {count} pins.',
  'teamwork.proofs.advisor.confirmRequired':
    'Please check the human confirmation box before creating a task from @{gm}.',
  'teamwork.proofs.advisor.staleError':
    'Organization, project, or proof changed. Please re-run @{gm} before applying.',
  'teamwork.proofs.advisor.error': 'Could not run @{gm} advisor right now. Please try again.',

  'teamwork.proofs.advisor.changeKind.minor_fix': 'Minor fix',
  'teamwork.proofs.advisor.changeKind.revision_request': 'Revision request',
  'teamwork.proofs.advisor.changeKind.scope_change': 'Scope change',
  'teamwork.proofs.advisor.changeKind.clarification': 'Clarification',

  'teamwork.proofs.advisor.priority.high': 'High priority',
  'teamwork.proofs.advisor.priority.medium': 'Medium priority',
  'teamwork.proofs.advisor.priority.low': 'Low priority',

  'teamwork.proofs.advisor.flag.OPEN_PINS_PENDING': 'Open pins pending',
  'teamwork.proofs.advisor.flag.NO_OPEN_PINS': 'No open pins',
  'teamwork.proofs.advisor.flag.CLIENT_TAINTED_FEEDBACK': 'Client tainted feedback',
  'teamwork.proofs.advisor.flag.CHANGES_REQUESTED': 'Changes requested',
  'teamwork.proofs.advisor.flag.UNLINKED_OPEN_PINS': 'Unlinked open pins',
  'teamwork.proofs.advisor.flag.MULTI_REVISION_FEEDBACK': 'Multi-revision feedback',
  'teamwork.proofs.advisor.flag.SCOPE_CHANGE_SIGNAL': 'Scope change signal',

  'teamwork.proofs.error.forbidden': 'You do not have permission to manage this proof.',
  'teamwork.proofs.error.conflict': 'This proof changed state or is locked. Please refresh.',
  'teamwork.proofs.error.generic': 'Action failed. Please try again.',
};
