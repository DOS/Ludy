// SPDX-License-Identifier: AGPL-3.0-only
// The extension's words in Vietnamese (the default and the fallback) and English, chosen once from the browser's interface language (#3008). The English consent text is the app
// recorder's (apps/app/src/i18n/messages, meetings.form); the Vietnamese method labels are the extension's own short forms. No dependency and no remote file: both sets ship in the package.
const VI = {
  title: 'Ludy',
  signInSubtitle: 'Ghi cuộc họp và lưu ghi chú nhanh vào Ludy Cloud.',
  signIn: 'Đăng nhập Ludy',
  signingIn: 'Đang mở trang đăng nhập...',
  signInFailed: 'Đăng nhập không thành công. Hãy thử lại.',
  signInDenied: 'Bạn đã không cho phép tiện ích.',
  connectedStatusOk: 'Đã kết nối',
  connectedStatusError: 'Chưa kết nối',
  connectedBody: 'Đã kết nối với Ludy. Bạn có thể đóng thẻ này và mở lại tiện ích.',
  connectedNothing: 'Không có lần đăng nhập nào đang chờ. Hãy mở tiện ích và bấm "Đăng nhập Ludy".',
  connectedCountdown: 'Tự đóng thẻ sau {seconds}s...',
  org: 'Tổ chức',
  addOrg: 'Kết nối tổ chức khác',
  signOut: 'Đăng xuất khỏi tiện ích',
  noFeatures: 'Tổ chức này chưa bật tính năng nào dùng được với tiện ích.',
  loadFailed: 'Không lấy được thông tin từ Ludy. Hãy đăng nhập lại.',
  loadFailedTransient: 'Không lấy được thông tin từ Ludy do lỗi mạng hoặc máy chủ. Hãy thử lại hoặc đăng nhập lại.',
  loadFailedTransientHint: 'Kết nối tạm thời gặp sự cố. Bạn có thể thử tải lại trước khi đăng nhập lại.',
  retryLoad: 'Thử lại',
  signInAgain: 'Đăng nhập lại',
  meetingsTab: 'Ghi cuộc họp',
  notesTab: 'Lưu nhanh',
  notesTitle: 'Lưu nhanh & Cắt trang web',
  notesAskNote: 'Kết nối này chưa có quyền Lưu nhanh & Cắt trang web.',
  notesReconnect: 'Bật quyền Ghi chú',
  notesPrivacyHint: 'Lưu ở chế độ riêng tư của bạn.',
  captureModeNote: 'Ghi chú',
  captureModeTodo: 'Việc cá nhân',
  captureTitleNote: 'Tiêu đề ghi chú',
  captureTitleNotePlaceholder: 'Nhập tiêu đề ghi chú...',
  captureTitleTodo: 'Tên việc cần làm',
  captureTitleTodoPlaceholder: 'Việc cần làm...',
  captureBody: 'Nội dung (Markdown)',
  captureBodyPlaceholder: 'Ghi chú nhanh...',
  captureTags: 'Nhãn (cách nhau bằng dấu phẩy)',
  captureTagsPlaceholder: 'ví dụ: họp, khách-hàng',
  captureDetails: 'Chi tiết thêm',
  captureDetailsPlaceholder: 'Ghi chú thêm cho việc này...',
  captureDueOn: 'Hạn hoàn thành',
  captureSourceLabel: 'Nguồn trang: {url}',
  captureSourceClear: 'Gỡ liên kết trang',
  captureSaveNote: 'Lưu ghi chú',
  captureSaveTodo: 'Lưu việc cá nhân',
  captureSaving: 'Đang lưu vào Ludy...',
  captureSavedNote: 'Đã lưu ghi chú riêng tư vào Ludy.',
  captureSavedTodo: 'Đã lưu việc cá nhân vào Ludy.',
  captureTitleRequired: 'Vui lòng nhập tiêu đề trước khi lưu.',
  captureSaveFailed: 'Không lưu được vào Ludy. Hãy thử lại.',
  clipperToggle: 'Bật Cắt trang web (Web Clipper)',
  clipperHint: 'Chỉ đọc trang đang mở khi bạn bấm nút Cắt.',
  clipperPermissionDenied: 'Chưa cấp quyền đọc tab hiện tại. Hãy bật lại và chọn "Cho phép".',
  clipNowButton: 'Cắt & lưu trang này',
  clipFillButton: 'Đọc vào khung trên',
  clipping: 'Đang đọc nội dung trang...',
  clipUnsupportedUrl: 'Chỉ cắt được trang web http hoặc https.',
  clipReopenRequired: 'Đã bật quyền Cắt trang web. Hãy đóng rồi mở lại tiện ích Ludy từ thanh công cụ trình duyệt để cắt trang này.',
  clipFailed: 'Không đọc được nội dung trang hiện tại.',
  clipFilled: 'Đã đọc nội dung trang vào khung. Hãy kiểm tra rồi bấm Lưu.',
  meetings: 'Ghi cuộc họp',
  agendaTitle: 'Sắp họp',
  agendaRefresh: 'Làm mới',
  agendaRefreshing: 'Đang làm mới...',
  agendaLine: 'Sắp họp: {title} {time}{where}',
  agendaUntitled: '(không có tên)',
  agendaRecord: 'Ghi cuộc họp này',
  agendaFilled: 'Đã điền tên cuộc họp. Xác nhận đồng ý bên dưới trước khi ghi.',
  agendaFilledReady: 'Đã điền tên cuộc họp. Bấm Bắt đầu ghi bên dưới để ghi âm.',
  agendaOff: 'Chưa bật đọc lịch trong Cài đặt Ludy.',
  agendaNote: 'Hiện tối đa 5 cuộc họp sắp tới trong 30 phút để điền nhanh tên cuộc họp.',
  agendaOn: 'Hiện cuộc họp sắp tới',
  agendaCountdown: {
    inProgress: 'Đang diễn ra',
    startingSoon: 'Sắp bắt đầu',
    inMinutes: 'Còn {minutes} phút',
    inHours: 'Còn {hours}g',
    inHoursMinutes: 'Còn {hours}g {minutes}p',
  },
  agendaPrepTitle: 'Chuẩn bị họp',
  agendaPrepFrom: 'Từ: {title}',
  agendaPrepActions: 'Việc còn dở',
  agendaPrepDecisions: 'Quyết định buổi trước',
  agendaPrepDue: 'Hạn {date}',
  agendaPrepOverdue: 'Quá hạn',
  agendaPrepCountActionOne: '{count} việc',
  agendaPrepCountActionMany: '{count} việc',
  agendaPrepCountDecisionOne: '{count} quyết định',
  agendaPrepCountDecisionMany: '{count} quyết định',
  agendaPrepCopy: 'Sao chép chuẩn bị',
  agendaPrepCopied: 'Đã sao chép nội dung chuẩn bị.',
  agendaPrepCopyFailed: 'Không sao chép được nội dung chuẩn bị. Hãy thử lại.',
  agendaPrepOpen: 'Mở trên Ludy',
  collapseLabel: 'Thu gọn',
  expandLabel: 'Mở rộng',
  recordingOptions: 'Tùy chọn cuộc họp',
  detectedBadgeTitle: 'Ludy: Đang trong {platform} - bấm để ghi âm',
  liveCallBanner: 'Đang trong cuộc họp {platform}',
  liveRedetect: 'Quét lại',
  liveRedetecting: 'Đang quét...',
  liveRedetectLabel: 'Quét lại tên cuộc họp từ tab đang mở',
  liveRedetectUpdated: 'Đã cập nhật tên cuộc họp: {title}.',
  liveRedetectKeptManual: 'Đã phát hiện phòng "{title}" (giữ tên bạn đã nhập).',
  liveRedetectNotFound: 'Chưa tìm thấy tên phòng trên tab này. Bạn có thể tự nhập tên bên dưới.',
  readinessLabel: 'Kiểm tra sẵn sàng ghi âm',
  readinessMicReady: 'Micro sẵn sàng',
  readinessMicPrompt: 'Chưa cấp quyền micro',
  readinessMicAllow: 'Bật micro',
  readinessMicBlocked: 'Micro bị chặn (chỉ ghi âm tab)',
  readinessTabRestricted: 'Trang hệ thống của trình duyệt không thể ghi âm. Hãy chuyển sang tab cuộc họp trước khi ghi.',
  recModeGroupLabel: 'Chế độ đang ghi',
  recModeTabAndMic: 'Tab + Micro',
  recModeTabOnly: 'Chỉ âm thanh tab',
  recModeWithVideo: 'Có video',
  recModeAudioOnly: 'Chỉ âm thanh',
  recModeStreaming: 'Đang truyền âm thanh',
  finalizing: 'Đang hoàn tất bản ghi...',
  enableAutoDetect: 'Bật tự phát hiện Meet/Zoom/Teams',
  autoDetectPermissionDenied: 'Chưa cấp quyền tự phát hiện cuộc họp. Bạn vẫn có thể bấm Bắt đầu ghi trên tab họp.',
  meetingsPermSummary: 'Xem quyền trình duyệt sẽ dùng',
  meetingsPermDetail: 'Ludy chỉ xin quyền ghi âm tab đang họp, micro, và tự phát hiện trên Meet/Zoom/Teams khi bạn bật tính năng này, không đọc lịch sử duyệt web.',
  clipperPermSummary: 'Chi tiết quyền Cắt trang web',
  clipperPermDetail: 'Chỉ đọc nội dung tab hiện tại khi bạn bấm nút Cắt & lưu hoặc Đọc vào khung trên; tắt công tắc sẽ thu hồi quyền ngay.',
  meetingsOn: 'Bật ghi cuộc họp',
  meetingsOff: 'Tắt và trả lại quyền',
  meetingsNote: 'Ghi âm tab họp hiện tại cùng micro và tải lên Ludy khi dừng.',
  permissionDenied: 'Chưa có quyền ghi tab. Hãy bấm lại và chọn "Cho phép".',
  meetingsReopenRequired: 'Đã bật quyền ghi cuộc họp. Hãy đóng rồi mở lại biểu tượng Ludy trên tab họp để bắt đầu ghi.',
  consentTitle: 'Xác nhận đồng ý ghi âm',
  consentRequired: 'Bắt buộc',
  consentNotice: 'Thông báo cho mọi người rằng cuộc họp được ghi âm trước khi bắt đầu.',
  noticeHeading: 'Thông báo ghi âm (để dán vào chat)',
  noticeCopy: 'Sao chép thông báo ghi âm',
  noticeCopied: 'Đã sao chép. Hãy dán vào khung chat cuộc họp.',
  noticeCopyFailed: 'Không sao chép được. Hãy chọn và chép đoạn trên.',
  noticeShowEn: 'Bản tiếng Anh',
  noticeShowVi: 'Bản tiếng Việt',
  strictNote: 'Tổ chức của bạn chỉ nhận thông báo bằng văn bản.',
  noticeDraft: 'Bản nháp chờ luật sư duyệt. Bạn tự dán vào khung chat.',
  meetingTitle: 'Tên cuộc họp',
  meetingTitlePlaceholder: 'Nhập tên cuộc họp...',
  quickTitle: 'Điền nhanh theo giờ',
  summaryTemplate: 'Mẫu biên bản',
  summaryTemplates: {
    general: 'Tóm tắt chung',
    briefing: 'Họp giao ban',
    customer: 'Họp khách hàng',
    supplier: 'Họp với nhà cung cấp',
    one_on_one: 'Họp 1:1',
  },
  meetingLanguage: 'Ngôn ngữ cuộc họp',
  meetingLanguages: {
    vi: 'Tiếng Việt',
    en: 'Tiếng Anh',
  },
  meetingVisibility: 'Quyền xem cuộc họp & bản ghi',
  meetingVisibilities: {
    attendees: 'Chỉ người tham dự',
    org: 'Toàn tổ chức',
  },
  meetingVisibilityHint: 'Áp dụng cho cả biên bản và bản ghi âm hoặc video.',
  linkProject: 'Dự án (tùy chọn)',
  linkParty: 'Khách hàng (tùy chọn)',
  linkNone: 'Không chọn',
  consentMethod: 'Đã báo cho người tham gia bằng cách nào',
  consentRemembered: 'Đã nhớ từ lần trước',
  consentMethods: { told_at_start: 'Nói ở đầu cuộc họp', in_invite: 'Ghi trong lời mời', in_writing: 'Bằng văn bản', in_call_chat: 'Đã dán thông báo vào khung chat cuộc họp' },
  consentChoose: 'Chọn...',
  consentConfirm: 'Tôi xác nhận đã thông báo và nhận được sự đồng thuận của tất cả người tham dự theo đúng quy định.',
  withVideo: 'Ghi cả video',
  liveNotes: 'Ghi chú trực tiếp',
  liveNotesHint: 'Gửi âm thanh trong lúc họp để Vy ghi chú (tốn thêm phút phiên âm).',
  start: 'Bắt đầu ghi',
  starting: 'Đang bắt đầu...',
  pause: 'Tạm dừng',
  pausing: 'Đang tạm dừng...',
  resume: 'Tiếp tục',
  resuming: 'Đang tiếp tục...',
  pausedBadge: 'Tạm dừng',
  pausedTitle: 'Ludy đang tạm dừng',
  pauseFailed: 'Không tạm dừng được ghi âm lúc này. Hãy thử lại.',
  resumeFailed: 'Không tiếp tục được ghi âm lúc này. Hãy thử lại.',
  stop: 'Dừng và tải lên',
  recording: 'Đang ghi',
  recBookmark: 'Đánh dấu {time}',
  recBookmarkLabel: 'Đánh dấu',
  recQuickTagGroupLabel: 'Đánh dấu nhanh khoảnh khắc',
  recMomentTags: {
    important: 'Quan trọng',
    action: 'Việc cần làm',
    decision: 'Quyết định',
    pricing: 'Giá/Chốt',
  },
  recMomentRisk: 'Rủi ro',
  recMomentQuestion: 'Câu hỏi',
  recMomentSaved: 'Đã đánh dấu {time} · {tag}',
  recMomentQueued: 'Đã xếp hàng {time} · {tag} ({count})',
  recNoteTimestampTitle: 'Mốc thời gian ghi chú: {time}',
  recNoteTimestampFrozenTitle: 'Đã giữ mốc thời gian ghi chú: {time}',
  recQuickNoteLabel: 'Ghi chú nhanh theo mốc thời gian',
  recQuickNotePlaceholder: 'Ghi chú nhanh... (Enter để lưu)',
  recQuickNoteSave: 'Lưu',
  recBookmarkSaved: 'Đã đánh dấu {time}.',
  recNoteSaved: 'Đã lưu ghi chú {time}.',
  recNoteQueued: 'Đã xếp hàng chờ gửi {time} ({count}).',
  recSyncSaved: 'Đã đồng bộ',
  recSyncQueued: 'Đang chờ gửi ({count})',
  recSyncFailed: 'Lỗi gửi ghi chú',
  recQueueFull: 'Hàng đợi ghi chú tạm đầy (tối đa 50 mục).',
  floatingBarLabel: 'Thanh ghi âm Ludy',
  floatingBarDragLabel: 'Kéo để di chuyển thanh ghi âm',
  floatingBarCollapse: 'Thu gọn thanh ghi âm',
  floatingBarExpand: 'Mở rộng thanh ghi âm',
  floatingBarNotePlaceholder: 'Ghi chú nhanh...',
  floatingBarNoteSave: 'Lưu ghi chú',
  floatingBarPause: 'Tạm dừng ghi âm',
  floatingBarResume: 'Tiếp tục ghi âm',
  floatingBarStop: 'Dừng ghi âm',
  floatingBarStatusSaved: 'Đã lưu',
  floatingBarStatusQueued: 'Chờ gửi ({count})',
  floatingBarStatusError: 'Chưa lưu được',
  preRecordPromptToggle: 'Tự nhắc ghi âm khi mở Meet/Zoom/Teams',
  preRecordPromptLabel: 'Gợi ý ghi âm cuộc họp Ludy',
  preRecordPromptTitle: 'Ghi cuộc họp {platform} với Ludy?',
  preRecordPromptBody: 'Ludy chỉ ghi khi bạn bấm xác nhận. Không có bot tham gia cuộc gọi.',
  preRecordPromptStart: 'Bắt đầu ghi',
  preRecordPromptDismiss: 'Bỏ qua cuộc gọi này',
  preRecordPromptClose: 'Đóng gợi ý ghi âm',
  preRecordPromptOpenFallback: 'Bấm biểu tượng Ludy trên thanh công cụ để xác nhận đồng ý và bắt đầu ghi.',
  recNoteTooLong: 'Ghi chú cuộc họp đã đạt giới hạn độ dài.',
  recNoteEnded: 'Bản ghi đã kết thúc, không thể thêm ghi chú.',
  recNoteFailed: 'Chưa lưu được ghi chú. Hãy thử lại.',
  recNotesListLabel: 'Ghi chú vừa thêm trong phiên này',
  recNotesCount: 'Ghi chú phiên này ({count})',
  recNotesCopy: 'Sao chép',
  recNotesCopyLabel: 'Sao chép tất cả ghi chú trong phiên này',
  recNotesCopied: 'Đã sao chép ghi chú phiên này.',
  recNotesCopyFailed: 'Không sao chép được ghi chú. Hãy thử lại.',
  uploading: 'Đang tải lên...',
  uploaded: 'Đã tải lên. Ludy đang xử lý cuộc họp.',
  uploadFailed: 'Chưa tải lên được. Bản ghi còn trên máy này, bạn có thể tải lại bên dưới.',
  stopFailed: 'Chưa dừng được ghi âm do lỗi kết nối với tiện ích. Hãy bấm Dừng lại.',
  recordingIdle: 'Không tìm thấy phiên ghi đang chạy.',
  recordingOtherOrg: 'Đang có phiên ghi ở một tài khoản hoặc tổ chức khác.',
  recordingVerifying: 'Đang xác nhận phiên ghi âm của bạn...',
  lostOtherOrg: 'Một phiên ghi ở tài khoản hoặc tổ chức khác đã tự dừng. Chuyển về đúng tài khoản để xem chi tiết.',
  lostVerifying: 'Đang xác nhận chi tiết phiên ghi âm đã dừng...',
  micMissing: 'Micro chưa được cho phép: bản ghi chỉ có âm thanh của tab, không có giọng bạn.',
  videoMissing: 'Tab này chưa cung cấp luồng video: bản ghi đang lưu âm thanh, không có hình ảnh.',
  pending: 'Bản ghi còn trên máy này',
  recentTitle: 'Cuộc họp vừa ghi gần đây',
  recentRefresh: 'Làm mới',
  recentRefreshing: 'Đang kiểm tra...',
  recentOpen: 'Mở',
  recentCopyLink: 'Sao chép link',
  recentLinkCopied: 'Đã sao chép link cuộc họp.',
  recentLinkCopyFailed: 'Không sao chép được link. Hãy thử lại.',
  recentStatus: {
    uploaded: 'Đã tải lên',
    processing: 'Đang xử lý',
    completed: 'Đã xong',
    error: 'Lỗi xử lý',
  },
  recentFiltersLabel: 'Lọc cuộc họp gần đây theo trạng thái',
  recentFilters: {
    all: 'Tất cả',
    ready: 'Sẵn sàng',
    processing: 'Đang xử lý',
    error: 'Lỗi',
  },
  recentFilterEmpty: {
    all: 'Chưa có cuộc họp nào gần đây.',
    ready: 'Chưa có cuộc họp nào sẵn sàng để mở.',
    processing: 'Không có cuộc họp nào đang xử lý.',
    error: 'Không có cuộc họp nào gặp lỗi.',
  },
  retry: 'Tải lên lại',
  pendingAutoUploading: 'Đang tự động tải lên...',
  pendingAutoRetrying: 'Đang tự động thử tải lên lại...',
  pendingAutoFailed: 'Chưa tự động tải lên được. Bạn có thể bấm Tải lên lại.',
  pendingAutoAuthError: 'Phiên đăng nhập đã hết hạn. Hãy đăng nhập lại rồi tải lên.',
  discard: 'Xóa khỏi máy',
  discardConfirm: 'Xóa vĩnh viễn bản ghi này khỏi máy? Bản ghi chưa tải lên sẽ bị mất.',
  discardConfirmAction: 'Xác nhận xóa vĩnh viễn',
  discardCancel: 'Giữ lại',
  recordingTitle: 'Ludy đang ghi',
  lostTitle: 'Ghi âm đã dừng',
  lostLine: 'Ghi âm đã dừng lúc {time}.',
  // Who holds a call that is already being captured (ADR-0055 slice 1, #4123; desktop added in slice 3, #4516): the kind of client, never a person.
  captureKinds: { extension: 'Tiện ích Ludy', app: 'Ứng dụng Ludy', desktop: 'Ứng dụng Ludy Desktop' },
  lostUploaded: 'Phần đã ghi đã được tải lên.',
  lostKept: 'Phần đã ghi còn trên máy này, bạn có thể tải lên lại bên dưới.',
  lostDismiss: 'Đã hiểu',
  lostReasons: {
    tab_closed: 'Tab họp đã đóng hoặc không còn cho ghi.',
    mic_lost: 'Micro bị mất.',
    permission_lost: 'Quyền ghi đã bị thu hồi.',
    storage_full: 'Máy không còn chỗ để lưu bản ghi.',
    left_screen: 'Màn hình ghi âm đã bị rời đi.',
    unknown: 'Trình duyệt đã dừng ghi.',
  },
  micTitle: 'Cho phép micro cho Ludy',
  micHeading: 'Cho phép micro cho tiện ích Ludy',
  micStatusWaiting: 'Chờ cấp quyền',
  micStatusOk: 'Đã cho phép',
  micStatusDenied: 'Chưa cho phép',
  micPrompt: 'Trình duyệt sẽ hỏi quyền dùng micro. Chọn "Cho phép" để Ludy ghi cả giọng của bạn.',
  micDone: 'Xong. Bạn có thể đóng thẻ này.',
  micDenied: 'Micro chưa được cho phép. Ludy vẫn ghi âm thanh của tab họp, nhưng không có giọng của bạn. Bạn có thể cho phép micro trong cài đặt trình duyệt.',
  micUnavailable: 'Trình duyệt này không cho dùng micro ở đây. Ludy vẫn ghi âm thanh của tab họp, nhưng không có giọng của bạn.',
  micRetry: 'Thử lại',
  micClose: 'Đóng thẻ',
  blockers: {
    invalid: 'Yêu cầu không hợp lệ.',
    title: 'Vui lòng nhập tên cuộc họp.',
    consentMethod: 'Vui lòng chọn cách đã báo cho người tham gia.',
    consentAgreed: 'Bạn phải xác nhận người tham gia đã đồng ý.',
    consentPolicy: 'Tổ chức này chỉ nhận thông báo bằng văn bản. Hãy chọn dán thông báo vào khung chat, ghi trong lời mời hoặc bằng văn bản.',
    permission: 'Chưa có quyền ghi tab. Hãy tắt rồi bật lại tính năng.',
    busy: 'Đang có một bản ghi khác.',
    signedOut: 'Hãy đăng nhập và bật ghi cuộc họp trước.',
    device: 'Không mở được âm thanh của tab. Hãy mở tab họp, bấm biểu tượng Ludy trên tab đó rồi thử lại.',
    tabActiveStream: 'Tab này đang được ghi âm bởi một phiên ghi hoặc tiện ích khác. Hãy dừng phiên ghi đó (hoặc tải lại tab cuộc họp) rồi thử lại.',
    tabUnsupported: 'Trang hệ thống hoặc cửa hàng tiện ích của trình duyệt không thể ghi âm. Hãy chuyển sang tab cuộc họp rồi thử lại.',
    store: 'Không lưu được bản ghi trên máy này.',
    setup: 'Không bắt đầu được. Hãy thử lại.',
    captureRunning: '{kind} đang ghi cuộc họp này từ {time}. Hãy dùng bản ghi đó, hoặc dừng nó trước khi ghi lại.',
    captureRunningUnknown: 'Cuộc họp này đang được ghi ở một nơi khác. Hãy dùng bản ghi đó, hoặc dừng nó trước khi ghi lại.',
    captureRunningOwn: 'Bạn đang ghi một cuộc họp bằng {kind} từ {time}. Hãy dừng bản ghi đó trước khi bắt đầu bản ghi mới.',
    linkTarget: 'Dự án hoặc khách hàng đã chọn không còn khả dụng. Hãy chọn lại hoặc bỏ chọn.',
  },
} as const;

// Build a deeply frozen, null-prototype copy of a string catalog so dynamic key lookups
// never resolve inherited Object.prototype members and runtime code cannot mutate shared strings.
type CatalogMap = { readonly [key: string]: string | CatalogMap };

function freezeCatalog<V extends CatalogMap>(source: V): V {
  const out = Object.create(null) as Record<string, string | CatalogMap>;
  for (const [key, value] of Object.entries(source)) {
    out[key] = typeof value === 'string' ? value : freezeCatalog(value);
  }
  return Object.freeze(out) as V;
}

// The same keys with any text: English may not repeat Vietnamese's literals, but must have every key (a missing one fails the type check and strings.test.ts).
type Widen<V> = { readonly [K in keyof V]: V[K] extends string ? string : Widen<V[K]> };
export type Strings = Widen<typeof VI>;

export const VIETNAMESE: Strings = freezeCatalog<Strings>(VI);

const EN: Strings = {
  title: 'Ludy',
  signInSubtitle: 'Record meetings and capture quick notes to Ludy Cloud.',
  signIn: 'Sign in to Ludy',
  signingIn: 'Opening the sign-in page...',
  signInFailed: 'Sign-in did not work. Please try again.',
  signInDenied: 'You did not allow the extension.',
  connectedStatusOk: 'Connected',
  connectedStatusError: 'Not connected',
  connectedBody: 'Connected to Ludy. You can close this tab and open the extension again.',
  connectedNothing: 'No sign-in is waiting. Open the extension and click "Sign in to Ludy".',
  connectedCountdown: 'Closing tab in {seconds}s...',
  org: 'Organization',
  addOrg: 'Connect another organization',
  signOut: 'Sign out of the extension',
  noFeatures: 'This organization has not turned on any feature that works with the extension.',
  loadFailed: 'Could not get the information from Ludy. Please sign in again.',
  loadFailedTransient: 'Could not get the information from Ludy due to a network or server error. Please try again or sign in again.',
  loadFailedTransientHint: 'The connection had a temporary issue. Try again before signing in again.',
  retryLoad: 'Try again',
  signInAgain: 'Sign in again',
  meetingsTab: 'Meetings',
  notesTab: 'Quick Capture',
  notesTitle: 'Quick Capture & Web Clipper',
  notesAskNote: 'This connection does not include Notes access yet.',
  notesReconnect: 'Enable Notes access',
  notesPrivacyHint: 'Always saved privately to you.',
  captureModeNote: 'Note',
  captureModeTodo: 'Personal to-do',
  captureTitleNote: 'Note title',
  captureTitleNotePlaceholder: 'Enter note title...',
  captureTitleTodo: 'To-do title',
  captureTitleTodoPlaceholder: 'What needs doing...',
  captureBody: 'Content (Markdown)',
  captureBodyPlaceholder: 'Quick note...',
  captureTags: 'Tags (comma-separated)',
  captureTagsPlaceholder: 'e.g. meeting, customer',
  captureDetails: 'Details',
  captureDetailsPlaceholder: 'Optional details for this to-do...',
  captureDueOn: 'Due date',
  captureSourceLabel: 'Source page: {url}',
  captureSourceClear: 'Remove page link',
  captureSaveNote: 'Save note',
  captureSaveTodo: 'Save to-do',
  captureSaving: 'Saving to Ludy...',
  captureSavedNote: 'Saved private note to Ludy.',
  captureSavedTodo: 'Saved personal to-do to Ludy.',
  captureTitleRequired: 'Please enter a title before saving.',
  captureSaveFailed: 'Could not save to Ludy. Please try again.',
  clipperToggle: 'Enable Web Clipper',
  clipperHint: 'Only reads the active tab when you click Clip.',
  clipperPermissionDenied: 'Permission to read the active tab was not granted. Toggle it again and choose "Allow".',
  clipNowButton: 'Clip & save this page',
  clipFillButton: 'Capture into form',
  clipping: 'Capturing page content...',
  clipUnsupportedUrl: 'Only http or https web pages can be clipped.',
  clipReopenRequired: 'Web Clipper permission was just enabled. Reopen the Ludy extension from the browser toolbar to clip this page.',
  clipFailed: 'Could not capture content from the current tab.',
  clipFilled: 'Captured page content into the form. Review and click Save.',
  meetings: 'Record meetings',
  agendaTitle: 'Starting soon',
  agendaRefresh: 'Refresh',
  agendaRefreshing: 'Refreshing...',
  agendaLine: 'Starting soon: {title} {time}{where}',
  agendaUntitled: '(no title)',
  agendaRecord: 'Record this meeting',
  agendaFilled: 'Meeting title filled. Confirm consent below before recording.',
  agendaFilledReady: 'Meeting title filled. Click Start recording below to record.',
  agendaOff: 'Calendar reading is off in Ludy Settings.',
  agendaNote: 'Show up to 5 upcoming meetings in the next 30 minutes to prefill the title.',
  agendaOn: 'Show upcoming meetings',
  agendaCountdown: {
    inProgress: 'In progress',
    startingSoon: 'Starting soon',
    inMinutes: 'In {minutes}m',
    inHours: 'In {hours}h',
    inHoursMinutes: 'In {hours}h {minutes}m',
  },
  agendaPrepTitle: 'Meeting prep',
  agendaPrepFrom: 'From: {title}',
  agendaPrepActions: 'Open actions',
  agendaPrepDecisions: 'Prior decisions',
  agendaPrepDue: 'Due {date}',
  agendaPrepOverdue: 'Overdue',
  agendaPrepCountActionOne: '{count} item',
  agendaPrepCountActionMany: '{count} items',
  agendaPrepCountDecisionOne: '{count} decision',
  agendaPrepCountDecisionMany: '{count} decisions',
  agendaPrepCopy: 'Copy prep',
  agendaPrepCopied: 'Copied meeting prep.',
  agendaPrepCopyFailed: 'Could not copy meeting prep. Please try again.',
  agendaPrepOpen: 'Open in Ludy',
  collapseLabel: 'Collapse',
  expandLabel: 'Expand',
  recordingOptions: 'Meeting options',
  detectedBadgeTitle: 'Ludy: {platform} detected - click to record',
  liveCallBanner: 'In a live {platform} call',
  liveRedetect: 'Re-detect',
  liveRedetecting: 'Detecting...',
  liveRedetectLabel: 'Re-detect meeting title from the active tab',
  liveRedetectUpdated: 'Updated meeting title: {title}.',
  liveRedetectKeptManual: 'Detected room "{title}" (kept your edited title).',
  liveRedetectNotFound: 'No room title found on this tab yet. You can enter a title below.',
  readinessLabel: 'Pre-recording readiness',
  readinessMicReady: 'Mic ready',
  readinessMicPrompt: 'Mic not granted',
  readinessMicAllow: 'Allow mic',
  readinessMicBlocked: 'Mic blocked (tab audio only)',
  readinessTabRestricted: 'Browser internal pages cannot be recorded. Switch to a meeting tab before recording.',
  recModeGroupLabel: 'Active capture mode',
  recModeTabAndMic: 'Tab + Mic',
  recModeTabOnly: 'Tab audio only',
  recModeWithVideo: 'With video',
  recModeAudioOnly: 'Audio only',
  recModeStreaming: 'Streaming audio',
  finalizing: 'Finalizing recording...',
  enableAutoDetect: 'Enable auto-detect for Meet/Zoom/Teams',
  autoDetectPermissionDenied: 'Auto-detect permission was not granted. You can still start recording on the meeting tab.',
  meetingsPermSummary: 'Browser permissions used',
  meetingsPermDetail: 'Ludy only requests tab audio capture, microphone, and live call detection on Meet/Zoom/Teams when enabled, never your browsing history.',
  clipperPermSummary: 'Web Clipper permission details',
  clipperPermDetail: 'Reads the active tab only when you click Clip or Capture into form; turning this off revokes access immediately.',
  meetingsOn: 'Turn on meeting recording',
  meetingsOff: 'Turn off and give the permission back',
  meetingsNote: 'Records the active meeting tab and your mic, uploading to Ludy when stopped.',
  permissionDenied: 'Tab recording is not allowed yet. Click again and choose "Allow".',
  meetingsReopenRequired: 'Meeting recording permission was just enabled. Close and reopen the Ludy icon on the meeting tab to start recording.',
  consentTitle: 'Recording consent',
  consentRequired: 'Required',
  consentNotice: 'Notify all participants that the meeting is recorded before starting.',
  noticeHeading: 'Recording notice (paste in chat)',
  noticeCopy: 'Copy recording notice',
  noticeCopied: 'Copied. Paste it in the call chat.',
  noticeCopyFailed: 'Could not copy. Select and copy the text above.',
  noticeShowEn: 'English version',
  noticeShowVi: 'Vietnamese version',
  strictNote: 'Your organization accepts only a written notice.',
  noticeDraft: 'Draft pending legal review. Paste into call chat yourself.',
  meetingTitle: 'Meeting title',
  meetingTitlePlaceholder: 'Enter meeting title...',
  quickTitle: 'Use current time',
  summaryTemplate: 'Minutes template',
  summaryTemplates: {
    general: 'General summary',
    briefing: 'Team briefing',
    customer: 'Customer meeting',
    supplier: 'Supplier meeting',
    one_on_one: 'One-on-one',
  },
  meetingLanguage: 'Meeting language',
  meetingLanguages: {
    vi: 'Vietnamese',
    en: 'English',
  },
  meetingVisibility: 'Who can access recording & minutes',
  meetingVisibilities: {
    attendees: 'Attendees only',
    org: 'Organization',
  },
  meetingVisibilityHint: 'Applies to both minutes and audio or video recordings.',
  linkProject: 'Project (optional)',
  linkParty: 'Customer (optional)',
  linkNone: 'None',
  consentMethod: 'How the participants were told',
  consentRemembered: 'Remembered from last time',
  consentMethods: { told_at_start: 'Announced verbally at the start of the meeting', in_invite: 'Stated in the meeting invitation', in_writing: 'Notified in writing prior to the meeting', in_call_chat: 'Pasted the notice in the meeting chat' },
  consentChoose: 'Choose...',
  consentConfirm: 'I confirm that all participants have been notified and gave consent according to regulations.',
  withVideo: 'Record video too',
  liveNotes: 'Live notes',
  liveNotesHint: 'Streams audio while recording for Vy live notes (uses transcription minutes).',
  start: 'Start recording',
  starting: 'Starting...',
  pause: 'Pause',
  pausing: 'Pausing...',
  resume: 'Resume',
  resuming: 'Resuming...',
  pausedBadge: 'Paused',
  pausedTitle: 'Ludy is paused',
  pauseFailed: 'Could not pause recording right now. Please try again.',
  resumeFailed: 'Could not resume recording right now. Please try again.',
  stop: 'Stop and upload',
  recording: 'Recording',
  recBookmark: 'Bookmark {time}',
  recBookmarkLabel: 'Bookmark',
  recQuickTagGroupLabel: 'One-tap moment bookmarks',
  recMomentTags: {
    important: 'Important',
    action: 'Action',
    decision: 'Decision',
    pricing: 'Pricing/Deal',
  },
  recMomentRisk: 'Risk',
  recMomentQuestion: 'Question',
  recMomentSaved: 'Bookmarked {time} · {tag}',
  recMomentQueued: 'Queued {time} · {tag} ({count})',
  recNoteTimestampTitle: 'Note timestamp: {time}',
  recNoteTimestampFrozenTitle: 'Frozen note timestamp: {time}',
  recQuickNoteLabel: 'Timestamped quick note',
  recQuickNotePlaceholder: 'Quick note... (Enter to save)',
  recQuickNoteSave: 'Save',
  recBookmarkSaved: 'Bookmarked {time}.',
  recNoteSaved: 'Saved note {time}.',
  recNoteQueued: 'Queued {time} for retry ({count}).',
  recSyncSaved: 'Synced',
  recSyncQueued: 'Queued ({count})',
  recSyncFailed: 'Sync error',
  recQueueFull: 'Note retry queue is full (max 50 items).',
  floatingBarLabel: 'Ludy capture bar',
  floatingBarDragLabel: 'Drag to move capture bar',
  floatingBarCollapse: 'Collapse capture bar',
  floatingBarExpand: 'Expand capture bar',
  floatingBarNotePlaceholder: 'Quick note...',
  floatingBarNoteSave: 'Save note',
  floatingBarPause: 'Pause recording',
  floatingBarResume: 'Resume recording',
  floatingBarStop: 'Stop recording',
  floatingBarStatusSaved: 'Saved',
  floatingBarStatusQueued: 'Queued ({count})',
  floatingBarStatusError: 'Save failed',
  preRecordPromptToggle: 'Auto-prompt on Meet/Zoom/Teams',
  preRecordPromptLabel: 'Ludy meeting recording prompt',
  preRecordPromptTitle: 'Record this {platform} call with Ludy?',
  preRecordPromptBody: 'Ludy only records after you confirm. No bot joins your call.',
  preRecordPromptStart: 'Start recording',
  preRecordPromptDismiss: 'Dismiss for this call',
  preRecordPromptClose: 'Close recording prompt',
  preRecordPromptOpenFallback: 'Click the Ludy icon in the toolbar to review consent and start recording.',
  recNoteTooLong: 'Meeting notes have reached the maximum length.',
  recNoteEnded: 'Recording has ended; notes can no longer be added.',
  recNoteFailed: 'Could not save note. Please try again.',
  recNotesListLabel: 'Notes added in this session',
  recNotesCount: 'Session notes ({count})',
  recNotesCopy: 'Copy',
  recNotesCopyLabel: 'Copy all notes from this session',
  recNotesCopied: 'Copied session notes.',
  recNotesCopyFailed: 'Could not copy notes. Please try again.',
  uploading: 'Uploading...',
  uploaded: 'Uploaded. Ludy is processing the meeting.',
  uploadFailed: 'Could not upload yet. The recording is still on this device, and you can retry below.',
  stopFailed: 'Could not stop the recording due to an extension connection error. Try clicking Stop again.',
  recordingIdle: 'No active recording was found.',
  recordingOtherOrg: 'A recording is in progress in another account or organization.',
  recordingVerifying: 'Verifying your recording session...',
  lostOtherOrg: 'A recording stopped in another account or organization. Switch back to view details.',
  lostVerifying: 'Verifying details for the stopped recording...',
  micMissing: 'The microphone is not allowed: the recording has the tab audio only, not your voice.',
  videoMissing: 'This tab did not provide a video track: the recording is saving audio only, without video.',
  pending: 'Recordings still on this device',
  recentTitle: 'Recent recordings',
  recentRefresh: 'Refresh',
  recentRefreshing: 'Checking...',
  recentOpen: 'Open',
  recentCopyLink: 'Copy link',
  recentLinkCopied: 'Copied meeting link.',
  recentLinkCopyFailed: 'Could not copy link. Please try again.',
  recentStatus: {
    uploaded: 'Uploaded',
    processing: 'Processing',
    completed: 'Ready',
    error: 'Needs review',
  },
  recentFiltersLabel: 'Filter recent recordings by status',
  recentFilters: {
    all: 'All',
    ready: 'Ready',
    processing: 'Processing',
    error: 'Needs review',
  },
  recentFilterEmpty: {
    all: 'No recent recordings yet.',
    ready: 'No recordings are ready to open yet.',
    processing: 'No recordings are currently processing.',
    error: 'No recordings need review.',
  },
  retry: 'Upload again',
  pendingAutoUploading: 'Uploading automatically...',
  pendingAutoRetrying: 'Retrying upload automatically...',
  pendingAutoFailed: 'Automatic upload stopped. You can click Upload again.',
  pendingAutoAuthError: 'Session expired. Sign in again to upload.',
  discard: 'Remove from this device',
  discardConfirm: 'Permanently delete this recording from this device? Unuploaded audio will be lost.',
  discardConfirmAction: 'Delete permanently',
  discardCancel: 'Keep',
  recordingTitle: 'Ludy is recording',
  lostTitle: 'Recording stopped',
  lostLine: 'Recording stopped at {time}.',
  captureKinds: { extension: 'The Ludy extension', app: 'The Ludy app', desktop: 'Ludy Desktop' },
  lostUploaded: 'What was recorded has been uploaded.',
  lostKept: 'What was recorded is still on this device, you can upload it again below.',
  lostDismiss: 'Got it',
  lostReasons: {
    tab_closed: 'The meeting tab was closed or can no longer be recorded.',
    mic_lost: 'The microphone was lost.',
    permission_lost: 'The permission to record was taken away.',
    storage_full: 'The device has no room left to save the recording.',
    left_screen: 'The recording screen was left.',
    unknown: 'The browser stopped recording.',
  },
  micTitle: 'Allow the microphone for Ludy',
  micHeading: 'Allow the microphone for the Ludy extension',
  micStatusWaiting: 'Permission needed',
  micStatusOk: 'Allowed',
  micStatusDenied: 'Not allowed',
  micPrompt: 'The browser will ask for permission to use the microphone. Choose "Allow" so Ludy records your voice too.',
  micDone: 'Done. You can close this tab.',
  micDenied: 'The microphone is not allowed. Ludy still records the audio of the meeting tab, but not your voice. You can allow the microphone in the browser settings.',
  micUnavailable: 'This browser does not allow the microphone here. Ludy still records the audio of the meeting tab, but not your voice.',
  micRetry: 'Try again',
  micClose: 'Close tab',
  blockers: {
    invalid: 'The request is not valid.',
    title: 'Enter the meeting title.',
    consentMethod: 'Choose how the participants were told.',
    consentAgreed: 'You must confirm the participants consented.',
    consentPolicy: 'This organization accepts only a written notice. Choose pasting the notice in the call chat, stating it in the invitation or notifying in writing.',
    permission: 'Tab recording is not allowed yet. Turn the feature off and on again.',
    busy: 'Another recording is in progress.',
    signedOut: 'Sign in and turn on meeting recording first.',
    device: 'Could not open the tab audio. Open the meeting tab, click the Ludy icon on that tab and try again.',
    tabActiveStream: 'This tab is already being captured by another recording or extension. Stop that capture (or reload the meeting tab) and try again.',
    tabUnsupported: 'Browser internal pages and extension store tabs cannot be recorded. Switch to a meeting tab and try again.',
    store: 'Could not save the recording on this device.',
    setup: 'Could not start. Please try again.',
    captureRunning: '{kind} has been recording this meeting since {time}. Use that recording, or stop it before recording again.',
    captureRunningUnknown: 'This meeting is already being recorded somewhere else. Use that recording, or stop it before recording again.',
    captureRunningOwn: 'You are already recording a meeting ({kind}, since {time}). Stop that recording before starting a new one.',
    linkTarget: 'The selected project or customer is no longer available. Choose another or leave it blank.',
  },
};

export const ENGLISH: Strings = freezeCatalog<Strings>(EN);

const STRICT_EN_BCP47_RE = /^en(?:[-_][a-z0-9]{1,8})*$/i;
const MAX_LANGUAGE_TAG_LENGTH = 128;
const MAX_NAVIGATOR_LANGUAGES = 64;

function hasControlOrBidi(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= value.length) return true;
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      const codePoint = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
      if (
        (codePoint >= 0xe0000 && codePoint <= 0xe007f) ||
        (codePoint >= 0xe0100 && codePoint <= 0xe01ef)
      ) {
        return true;
      }
      i += 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x00ad ||
      code === 0x034f ||
      code === 0x061c ||
      code === 0x115f ||
      code === 0x1160 ||
      code === 0x180e ||
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x2028 && code <= 0x202e) ||
      (code >= 0x2060 && code <= 0x206f) ||
      code === 0x2800 ||
      code === 0x3164 ||
      (code >= 0xfe00 && code <= 0xfe0f) ||
      code === 0xfeff ||
      code === 0xffa0
    ) {
      return true;
    }
  }
  return false;
}

// English for a strict BCP-47 English tag (en, en-US, en-GB, EN_us...); Vietnamese for anything else,
// including blank, malformed, overlong, or control/bidi-bearing inputs.
export function chooseStrings(language: string | undefined | null): Strings {
  if (typeof language !== 'string' || language.length === 0 || language.length > MAX_LANGUAGE_TAG_LENGTH) {
    return VIETNAMESE;
  }
  if (hasControlOrBidi(language)) return VIETNAMESE;
  const trimmed = language.replace(/^ +| +$/g, '');
  return STRICT_EN_BCP47_RE.test(trimmed) ? ENGLISH : VIETNAMESE;
}

export interface BrowserLanguageEnv {
  readonly chrome?: unknown;
  readonly navigator?: unknown;
}

function validLanguageCandidate(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_LANGUAGE_TAG_LENGTH) {
    return undefined;
  }
  if (value.trim() === '' || hasControlOrBidi(value)) {
    return undefined;
  }
  return value;
}

function readChromeGlobal(): unknown {
  return typeof chrome === 'undefined' ? undefined : chrome;
}

function readNavigatorGlobal(): unknown {
  return typeof navigator === 'undefined' ? undefined : navigator;
}

// The browser's own language (the language of its interface), falling back to navigator.language and
// navigator.languages when there is no extension API (or when it is blank, non-string, or restricted).
export function browserLanguage(env?: BrowserLanguageEnv): string | undefined {
  const useEnv = env !== undefined;

  try {
    const chromeObj: unknown = useEnv ? env.chrome : readChromeGlobal();
    if (typeof chromeObj === 'object' && chromeObj !== null) {
      const i18n: unknown = (chromeObj as { i18n?: unknown }).i18n;
      if (typeof i18n === 'object' && i18n !== null) {
        const getUILanguage: unknown = (i18n as { getUILanguage?: unknown }).getUILanguage;
        if (typeof getUILanguage === 'function') {
          const candidate = validLanguageCandidate((getUILanguage as () => unknown).call(i18n));
          if (candidate !== undefined) return candidate;
        }
      }
    }
  } catch {
    // Fall through to navigator when chrome.i18n is absent, restricted, or throws.
  }

  let navObj: unknown;
  try {
    navObj = useEnv ? env.navigator : readNavigatorGlobal();
  } catch {
    return undefined;
  }

  if (typeof navObj === 'object' && navObj !== null) {
    try {
      const candidate = validLanguageCandidate((navObj as { language?: unknown }).language);
      if (candidate !== undefined) return candidate;
    } catch {
      // Fall through to navigator.languages when navigator.language is restricted or throws.
    }

    try {
      const langs: unknown = (navObj as { languages?: unknown }).languages;
      if (Array.isArray(langs)) {
        const limit = Math.min(langs.length, MAX_NAVIGATOR_LANGUAGES);
        for (let i = 0; i < limit; i += 1) {
          try {
            if (!Object.hasOwn(langs, i)) continue;
            const candidate = validLanguageCandidate(langs[i]);
            if (candidate !== undefined) return candidate;
          } catch {
            // Skip throwing element getters and continue scanning remaining preferences.
          }
        }
      }
    } catch {
      // Fall back to default catalog when navigator.languages is restricted or throws.
    }
  }

  return undefined;
}

export const T: Strings = chooseStrings(browserLanguage());
