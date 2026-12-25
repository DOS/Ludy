// SPDX-License-Identifier: AGPL-3.0-only
// Highlight Clips Library (Initiative 4K-2, #12969): pure clip catalog builder, entity option merger,
// Vietnam-timezone date range + 5+1 marker kind + Vietnamese diacritic-tolerant keyword filtering,
// linear-time PII/UUID/URL/media-ticket scrubbed citation formatter, Quote draft notes append + optimistic-lock
// payload builder (preserving all lines & Decimal money strings verbatim), CRLF-safe mailto builder,
// scoped private-notes concurrency helper, and self-contained VI/EN bilingual copy map.
// Works 100% with AI off; zero em dashes; strict Vy-only compliance.
import {
  QUOTE_TEXT_MAX,
  vietnamDate,
  zBaseCurrency,
  type HighlightReelItem,
  type HighlightReelTargetKind,
  type MeetingListItem,
  type MeetingListLink,
  type Quote,
  type QuoteLine,
  type QuoteLineInput,
  type QuoteSave,
} from '@ludy/kernel-contract';
import {
  buildInternalClipUrl,
  formatClipParam,
  formatClipTimestamp,
  sanitizeClipText,
} from './meeting-clips.ts';
import {
  PARSED_LIVE_MARKER_CATEGORIES,
  boundTextToMaxUtf16AstralSafe,
  extractLiveMomentMarkers,
  formatMarkerClock,
  getParsedMarkerCategoryLabel,
  liveMarkerToneClass,
  type ParsedLiveMarkerCategory,
} from './meeting-live-markers.ts';
import type {
  MeetingReelClipKindFilter,
  MeetingReelDateRange,
  ReelLocale,
} from './meeting-reel.ts';
import { entityChoicesOf, meetingDateRangeBounds } from './meetings-list.ts';
import { sanitizeInternalShareText, scrubExternalShareText } from './meeting-smart-share.ts';
import { foldWord } from './search-fold.ts';

export type HighlightLibraryLocale = ReelLocale;
export type HighlightLibraryScopeKind = 'all' | HighlightReelTargetKind;
export type HighlightLibraryClipSource = 'highlight' | 'private_marker';
export type HighlightLibraryClipKind = ParsedLiveMarkerCategory | 'highlight';

export const PRIVATE_NOTES_FETCH_MAX = 15;
export const PRIVATE_NOTES_CONCURRENCY = 3;
export const EMAIL_DRAFT_SUBJECT_MAX = 160;
export const EMAIL_DRAFT_BODY_MAX = 4000;
export const MAILTO_URL_MAX_LENGTH = 1800;

const ENTITY_OPTIONS_MAX = 200;
const QUERY_TOKENS_MAX = 8;
const CAPTION_PREVIEW_MAX_CHARS = 260;

// Linear-time token/ticket/JWT scrubbers complementing scrubExternalShareText (zero nested quantifiers).
const SECRET_KV_RE =
  /\b(?:ticket|token|sig|auth|access_token|refresh_token|api_key|apikey|secret)\s*[=:]\s*[^\s,;'"<>()[\]]{1,512}/gi;
const BEARER_TOKEN_RE = /\bBearer\s+[A-Za-z0-9._~+/-]{8,512}={0,2}/gi;
const JWT_TOKEN_RE = /\beyJ[A-Za-z0-9_-]{8,256}\.[A-Za-z0-9_-]{8,512}\.[A-Za-z0-9_-]{8,256}\b/g;
const LUDY_KEY_RE = /\bludy_[A-Za-z0-9_-]{8,128}\b/gi;
const SIMPLE_EMAIL_ADDR_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
const UNSAFE_MAILTO_HEADER_RE = /[\r\n\u0085\u2028\u2029\p{Cc}\p{Cf}\p{Cs}]+/gu;
const UNSAFE_MULTILINE_RE = /(?:(?![\n])\p{Cc}|[\p{Cf}\p{Cs}])+/gu;
const LONG_DASH_RE = /[\u2013\u2014]/g;

export interface HighlightLibraryClip {
  readonly id: string;
  readonly source: HighlightLibraryClipSource;
  readonly kind: HighlightLibraryClipKind;
  readonly isPrivate: boolean;
  readonly highlightId: string | null;
  readonly meetingId: string;
  readonly meetingTitle: string;
  readonly meetingStartedAt: string | null;
  readonly startSeconds: number;
  readonly endSeconds: number;
  readonly clipEndSeconds: number;
  readonly speakerLabel: string | null;
  readonly quote: string;
  readonly captionPreview: string | null;
  readonly mine: boolean;
  readonly markedBy: string | null;
  readonly hasAudio: boolean;
  readonly hasVideo: boolean;
  readonly links: readonly MeetingListLink[];
  readonly rawReelItem?: HighlightReelItem | undefined;
}

export interface HighlightEntityOption {
  readonly id: string;
  readonly name: string;
  readonly count: number;
}

export interface HighlightEntityOptionsByKind {
  readonly party: readonly HighlightEntityOption[];
  readonly deal: readonly HighlightEntityOption[];
  readonly project: readonly HighlightEntityOption[];
}

export interface HighlightLibraryFilterInput {
  readonly targetKind?: HighlightReelTargetKind | undefined;
  readonly targetId?: string | undefined;
  readonly meetingIds?: readonly string[] | undefined;
  readonly mineOnly?: boolean | undefined;
  readonly kind?: MeetingReelClipKindFilter | undefined;
  readonly range?: MeetingReelDateRange | undefined;
  readonly q?: string | undefined;
}

export interface HighlightLibraryFilterOptions {
  readonly now?: Date | undefined;
  /**
   * When true, `source === 'highlight'` items were already filtered server-side by `targetKind` + `targetId`
   * via `meetings.highlight.listReel`, so meetings with >10 display links are never falsely dropped client-side.
   */
  readonly serverScopedTargetMatchesHighlights?: boolean | undefined;
  /**
   * Lowercased meeting IDs returned by a server-scoped `meetings.list({ partyId | dealId | projectId })` query,
   * ensuring private markers on meetings older than the 200-row unscoped list or with >10 links are retained.
   */
  readonly serverScopedMeetingIds?: ReadonlySet<string> | undefined;
}

export type HighlightKindCounts = Readonly<Record<MeetingReelClipKindFilter, number>>;

export interface HighlightLibraryCopy {
  readonly viewGroupLabel: string;
  readonly viewLibrary: string;
  readonly viewPlayer: string;
  readonly libraryRegionLabel: string;
  readonly scopeLabel: string;
  readonly scopeAll: string;
  readonly scopeParty: string;
  readonly scopeDeal: string;
  readonly scopeProject: string;
  readonly entityLabel: string;
  readonly entityPlaceholder: (scopeLabel: string) => string;
  readonly entityAllOption: (scopeLabel: string) => string;
  readonly entityCountSuffix: (count: number) => string;
  readonly rangeLabel: string;
  readonly rangeAll: string;
  readonly range7d: string;
  readonly range30d: string;
  readonly rangeThisMonth: string;
  readonly searchLabel: string;
  readonly searchPlaceholder: string;
  readonly clearSearch: string;
  readonly mineOnlyToggle: string;
  readonly privateMarkersToggle: string;
  readonly privateMarkersLoading: string;
  readonly privateMarkersError: string;
  readonly privateMarkersRetry: string;
  readonly meetingsLinksError: string;
  readonly privateMarkersHint: (cap: number) => string;
  readonly privateBadge: string;
  readonly truncatedLibraryNotice: (count: number) => string;
  readonly truncatedEmptyHint: (count: number) => string;
  readonly kindGroupLabel: string;
  readonly kindAll: string;
  readonly kindHighlight: string;
  readonly clearFilters: string;
  readonly resultsSummary: (shown: number, total: number) => string;
  readonly actionPlay: string;
  readonly actionOpenMeetingClip: string;
  readonly actionCopyCitation: string;
  readonly actionCopiedCitation: string;
  readonly actionInsertQuote: string;
  readonly actionInsertEmail: string;
  readonly copiedCitationLive: string;
  readonly copyCitationFailedLive: string;
  readonly emptyFilteredTitle: string;
  readonly emptyFilteredDesc: string;
  readonly privateWarningTitle: string;
  readonly privateWarningDesc: string;
  readonly closeDialog: string;
  readonly cancel: string;
  readonly quoteDialogTitle: string;
  readonly quoteDialogDesc: string;
  readonly quoteDealLabel: string;
  readonly quoteDealPlaceholder: string;
  readonly quoteSelectLabel: string;
  readonly quoteDraftBadge: string;
  readonly quoteSummaryLine: (lineCount: number, totalText: string, version: number) => string;
  readonly quoteImmutableNotice: string;
  readonly quoteNotesLabel: string;
  readonly quoteNotesCounter: (used: number, max: number) => string;
  readonly quoteNotesDoesNotFit: (max: number) => string;
  readonly quoteInsertCitationRetry: string;
  readonly quoteSaveButton: string;
  readonly quoteSavingButton: string;
  readonly quoteSavedStatus: string;
  readonly quoteOpenDealLink: string;
  readonly quoteOpenListLink: string;
  readonly quoteRetryRefresh: string;
  readonly quoteLoadMoreDeals: string;
  readonly quoteLoadingMoreDeals: string;
  readonly quoteRetryDeals: string;
  readonly quoteCrmOffTitle: string;
  readonly quoteCrmOffDesc: string;
  readonly quoteNoDraftTitle: string;
  readonly quoteNoDraftDesc: string;
  readonly quoteFallbackCopy: string;
  readonly quoteFallbackCopied: string;
  readonly quoteLoadingDrafts: string;
  readonly quoteLoadingDetail: string;
  readonly quoteViewerBlocked: string;
  readonly emailDialogTitle: string;
  readonly emailDialogDesc: string;
  readonly emailClientSafeLabel: string;
  readonly emailClientSafeHintOn: string;
  readonly emailClientSafeHintOff: string;
  readonly emailModeSwitchConfirm: string;
  readonly emailModeSwitchApply: string;
  readonly emailModeSwitchKeep: string;
  readonly emailSubjectLabel: string;
  readonly emailBodyLabel: string;
  readonly emailManualSendNotice: string;
  readonly emailCopyButton: string;
  readonly emailCopiedButton: string;
  readonly emailCopiedLive: string;
  readonly emailCopyFailedLive: string;
  readonly emailOpenAppButton: string;
  readonly emailOpenFollowupButton: string;
  readonly emailMailtoTruncatedNotice: string;
  readonly emailDefaultSubject: (meetingTitle: string) => string;
  readonly emailDefaultIntroClient: string;
  readonly emailDefaultIntroInternal: string;
  readonly emailInternalLinkLabel: string;
  readonly unnamedMeeting: string;
  readonly linkOverflow: (count: number) => string;
}

export const HIGHLIGHT_LIBRARY_COPY: Readonly<Record<HighlightLibraryLocale, HighlightLibraryCopy>> =
  Object.freeze({
    vi: Object.freeze<HighlightLibraryCopy>({
      viewGroupLabel: 'Chế độ hiển thị đoạn nổi bật',
      viewLibrary: 'Thư viện trích đoạn',
      viewPlayer: 'Trình phát liên tiếp',
      libraryRegionLabel: 'Thư viện trích đoạn cuộc họp',
      scopeLabel: 'Phạm vi',
      scopeAll: 'Tất cả',
      scopeParty: 'Khách hàng',
      scopeDeal: 'Cơ hội',
      scopeProject: 'Dự án',
      entityLabel: 'Đối tượng lọc',
      entityPlaceholder: (scopeLabel) => `Chọn ${scopeLabel.toLowerCase()}...`,
      entityAllOption: (scopeLabel) => `Tất cả ${scopeLabel.toLowerCase()}`,
      entityCountSuffix: (count) => `(${count} cuộc họp)`,
      rangeLabel: 'Thời gian',
      rangeAll: 'Tất cả thời gian',
      range7d: '7 ngày qua',
      range30d: '30 ngày qua',
      rangeThisMonth: 'Tháng này',
      searchLabel: 'Tìm theo từ khóa',
      searchPlaceholder: 'Tìm câu nói, người nói, cuộc họp...',
      clearSearch: 'Xóa từ khóa',
      mineOnlyToggle: 'Chỉ của tôi',
      privateMarkersToggle: 'Gồm mốc đánh dấu riêng của tôi',
      privateMarkersLoading: 'Đang tải mốc ghi chú riêng...',
      privateMarkersError: 'Không tải được mốc ghi chú riêng. Hãy thử lại.',
      privateMarkersRetry: 'Thử lại',
      meetingsLinksError: 'Không tải được liên kết khách hàng, cơ hội và dự án của cuộc họp.',
      privateMarkersHint: (cap) =>
        `Đọc tối đa ${cap} cuộc họp gần nhất do bạn ghi; chỉ mình bạn thấy các mốc này.`,
      privateBadge: 'Ghi chú riêng',
      truncatedLibraryNotice: (count) =>
        `Đang lọc trong ${count} đoạn nổi bật mới nhất; chọn khách hàng, cơ hội hoặc dự án để thu hẹp tìm kiếm.`,
      truncatedEmptyHint: (count) =>
        `Hiện chỉ tìm trong ${count} đoạn nổi bật mới nhất. Hãy nới lỏng bộ lọc hoặc chọn khách hàng, cơ hội, dự án cụ thể để tải đúng nhóm cuộc họp.`,
      kindGroupLabel: 'Lọc theo loại khoảnh khắc',
      kindAll: 'Tất cả',
      kindHighlight: 'Đoạn nổi bật',
      clearFilters: 'Xóa bộ lọc',
      resultsSummary: (shown, total) =>
        shown === total
          ? `${shown} trích đoạn`
          : `Đang hiện ${shown} / ${total} trích đoạn`,
      actionPlay: 'Phát đoạn',
      actionOpenMeetingClip: 'Mở tại cuộc họp',
      actionCopyCitation: 'Sao chép trích dẫn',
      actionCopiedCitation: 'Đã sao chép',
      actionInsertQuote: 'Chèn vào Báo giá',
      actionInsertEmail: 'Chèn vào Email nháp',
      copiedCitationLive: 'Đã sao chép trích dẫn sạch vào bộ nhớ tạm.',
      copyCitationFailedLive: 'Không thể sao chép trích dẫn.',
      emptyFilteredTitle: 'Không có trích đoạn phù hợp',
      emptyFilteredDesc:
        'Thử nới lỏng bộ lọc khách hàng, loại mốc, khoảng thời gian hoặc từ khóa tìm kiếm.',
      privateWarningTitle: 'Nội dung từ Ghi chú riêng',
      privateWarningDesc:
        'Mốc này nằm trong ghi chú riêng của người ghi cuộc họp. Hãy kiểm tra kỹ câu chữ trước khi đưa vào báo giá hoặc email gửi ra ngoài.',
      closeDialog: 'Đóng hộp thoại',
      cancel: 'Hủy',
      quoteDialogTitle: 'Chèn trích dẫn vào Báo giá nháp',
      quoteDialogDesc:
        'Chỉ nối thêm trích dẫn đã làm sạch vào mục Ghi chú của báo giá nháp; đơn giá, dòng hàng và VAT giữ nguyên tuyệt đối.',
      quoteDealLabel: 'Cơ hội bán hàng',
      quoteDealPlaceholder: 'Chọn cơ hội bán hàng...',
      quoteSelectLabel: 'Báo giá nháp',
      quoteDraftBadge: 'Bản nháp',
      quoteSummaryLine: (lineCount, totalText, version) =>
        `${lineCount} dòng hàng · Tổng ${totalText} · Phiên bản v${version}`,
      quoteImmutableNotice:
        'Thao tác này chỉ cập nhật Ghi chú của bản nháp và không gửi báo giá cho khách hàng.',
      quoteNotesLabel: 'Nội dung Ghi chú báo giá (có thể chỉnh sửa trước khi lưu)',
      quoteNotesCounter: (used, max) => `${used} / ${max} ký tự`,
      quoteNotesDoesNotFit: (max) =>
        `Ghi chú báo giá không đủ chỗ cho toàn bộ trích dẫn (giới hạn ${max} ký tự). Hãy rút gọn ghi chú rồi nhấn chèn lại, hoặc sao chép trích dẫn thủ công.`,
      quoteInsertCitationRetry: 'Chèn lại trích dẫn',
      quoteSaveButton: 'Lưu vào ghi chú báo giá nháp',
      quoteSavingButton: 'Đang lưu...',
      quoteSavedStatus: 'Đã lưu trích dẫn vào ghi chú báo giá nháp.',
      quoteOpenDealLink: 'Mở tab Báo giá của cơ hội',
      quoteOpenListLink: 'Mở danh sách Báo giá',
      quoteRetryRefresh: 'Tải lại phiên bản mới nhất',
      quoteLoadMoreDeals: 'Tải thêm cơ hội',
      quoteLoadingMoreDeals: 'Đang tải thêm...',
      quoteRetryDeals: 'Thử lại',
      quoteCrmOffTitle: 'Chưa bật ứng dụng Bán hàng (CRM)',
      quoteCrmOffDesc:
        'Bạn vẫn có thể sao chép trích dẫn đã làm sạch bên dưới để dán vào báo giá của mình.',
      quoteNoDraftTitle: 'Cơ hội này chưa có báo giá nháp',
      quoteNoDraftDesc:
        'Hãy tạo báo giá nháp trong cơ hội hoặc sao chép trích dẫn sạch để dán thủ công.',
      quoteFallbackCopy: 'Sao chép trích dẫn cho báo giá',
      quoteFallbackCopied: 'Đã sao chép cho báo giá',
      quoteLoadingDrafts: 'Đang tải danh sách báo giá nháp...',
      quoteLoadingDetail: 'Đang tải chi tiết báo giá nháp...',
      quoteViewerBlocked: 'Tài khoản chỉ xem không thể chỉnh sửa báo giá.',
      emailDialogTitle: 'Chèn trích dẫn vào Email nháp',
      emailDialogDesc:
        'Chỉnh sửa tiêu đề và nội dung email trước khi sao chép hoặc mở ứng dụng email của bạn.',
      emailClientSafeLabel:
        'Chế độ gửi khách hàng (ẩn liên kết nội bộ & thông tin nhạy cảm)',
      emailClientSafeHintOn:
        'Đang ẩn email, số điện thoại, mã nội bộ, đường dẫn nội bộ và vé phát video.',
      emailClientSafeHintOff:
        'Chế độ đồng nghiệp nội bộ: kèm liên kết cuộc họp nội bộ an toàn (không chứa mã xác thực).',
      emailModeSwitchConfirm:
        'Đổi chế độ sẽ tạo lại tiêu đề và nội dung từ trích dẫn, thay thế phần bạn vừa chỉnh sửa.',
      emailModeSwitchApply: 'Áp dụng mẫu mới',
      emailModeSwitchKeep: 'Giữ nội dung đang sửa',
      emailSubjectLabel: 'Tiêu đề email',
      emailBodyLabel: 'Nội dung bản nháp email',
      emailManualSendNotice:
        'Ludy không tự động gửi email. Bạn kiểm tra nội dung rồi tự sao chép hoặc mở ứng dụng email để gửi.',
      emailCopyButton: 'Sao chép bản nháp email',
      emailCopiedButton: 'Đã sao chép bản nháp',
      emailCopiedLive: 'Đã sao chép bản nháp email vào bộ nhớ tạm.',
      emailCopyFailedLive: 'Không thể sao chép bản nháp email.',
      emailOpenAppButton: 'Mở ứng dụng Email',
      emailOpenFollowupButton: 'Mở soạn thư cảm ơn cuộc họp',
      emailMailtoTruncatedNotice:
        'Nội dung dài hơn giới hạn đường dẫn mailto nên đã rút gọn khi mở ứng dụng Email; dùng nút Sao chép để lấy toàn bộ.',
      emailDefaultSubject: (meetingTitle) => `Trích dẫn từ cuộc họp: ${meetingTitle}`,
      emailDefaultIntroClient: 'Chào anh/chị,\n\nGửi anh/chị đoạn trích dẫn từ cuộc họp vừa trao đổi:',
      emailDefaultIntroInternal: 'Gửi mọi người đoạn trích dẫn từ cuộc họp:',
      emailInternalLinkLabel: 'Liên kết cuộc họp nội bộ:',
      unnamedMeeting: 'Cuộc họp',
      linkOverflow: (count) => `+${count}`,
    }),
    en: Object.freeze<HighlightLibraryCopy>({
      viewGroupLabel: 'Highlight clips display mode',
      viewLibrary: 'Clips library',
      viewPlayer: 'Sequential player',
      libraryRegionLabel: 'Meeting highlight clips library',
      scopeLabel: 'Scope',
      scopeAll: 'All',
      scopeParty: 'Customer',
      scopeDeal: 'Deal',
      scopeProject: 'Project',
      entityLabel: 'Filter target',
      entityPlaceholder: (scopeLabel) => `Select ${scopeLabel.toLowerCase()}...`,
      entityAllOption: (scopeLabel) => `All ${scopeLabel.toLowerCase()}s`,
      entityCountSuffix: (count) => `(${count} ${count === 1 ? 'meeting' : 'meetings'})`,
      rangeLabel: 'Date range',
      rangeAll: 'All time',
      range7d: 'Last 7 days',
      range30d: 'Last 30 days',
      rangeThisMonth: 'This month',
      searchLabel: 'Search by keyword',
      searchPlaceholder: 'Search quotes, speakers, meetings...',
      clearSearch: 'Clear keyword',
      mineOnlyToggle: 'Mine only',
      privateMarkersToggle: 'Include my private moment markers',
      privateMarkersLoading: 'Loading private moment markers...',
      privateMarkersError: 'Could not load private moment markers. Please try again.',
      privateMarkersRetry: 'Retry',
      meetingsLinksError: 'Could not load linked customers, deals, and projects for meetings.',
      privateMarkersHint: (cap) =>
        `Reads up to ${cap} latest meetings you recorded; only you can see these private notes.`,
      privateBadge: 'Private note',
      truncatedLibraryNotice: (count) =>
        `Filtering within the ${count} most recent highlights; pick a customer, deal, or project to narrow the search.`,
      truncatedEmptyHint: (count) =>
        `Currently searching only the ${count} most recent highlights. Loosen filters or select a specific customer, deal, or project to load that group.`,
      kindGroupLabel: 'Filter by moment kind',
      kindAll: 'All',
      kindHighlight: 'Highlight',
      clearFilters: 'Reset filters',
      resultsSummary: (shown, total) =>
        shown === total
          ? `${shown} ${shown === 1 ? 'clip' : 'clips'}`
          : `Showing ${shown} / ${total} clips`,
      actionPlay: 'Play clip',
      actionOpenMeetingClip: 'Open in meeting',
      actionCopyCitation: 'Copy citation',
      actionCopiedCitation: 'Copied',
      actionInsertQuote: 'Insert into Quote',
      actionInsertEmail: 'Insert into Email draft',
      copiedCitationLive: 'Copied scrubbed citation to clipboard.',
      copyCitationFailedLive: 'Could not copy citation.',
      emptyFilteredTitle: 'No matching clips',
      emptyFilteredDesc:
        'Try adjusting the customer, marker kind, date range, or keyword filter.',
      privateWarningTitle: 'Private recorder note',
      privateWarningDesc:
        'This moment comes from your private meeting notes. Review the wording carefully before sharing it in a quote or email.',
      closeDialog: 'Close dialog',
      cancel: 'Cancel',
      quoteDialogTitle: 'Insert citation into Draft Quote',
      quoteDialogDesc:
        'Appends only the scrubbed citation to the draft quote Notes; line items, prices, and VAT remain untouched.',
      quoteDealLabel: 'Deal',
      quoteDealPlaceholder: 'Select a deal...',
      quoteSelectLabel: 'Draft quote',
      quoteDraftBadge: 'Draft',
      quoteSummaryLine: (lineCount, totalText, version) =>
        `${lineCount} ${lineCount === 1 ? 'line' : 'lines'} · Total ${totalText} · v${version}`,
      quoteImmutableNotice:
        'This only updates draft Notes and never sends the quote to the customer.',
      quoteNotesLabel: 'Quote notes (editable before saving)',
      quoteNotesCounter: (used, max) => `${used} / ${max} chars`,
      quoteNotesDoesNotFit: (max) =>
        `Existing quote notes do not have enough room for the full citation (${max}-char limit). Shorten the notes and re-insert, or copy the citation manually.`,
      quoteInsertCitationRetry: 'Insert citation',
      quoteSaveButton: 'Save to draft quote notes',
      quoteSavingButton: 'Saving...',
      quoteSavedStatus: 'Saved citation into draft quote notes.',
      quoteOpenDealLink: 'Open deal Quotes tab',
      quoteOpenListLink: 'Open Quotes list',
      quoteRetryRefresh: 'Reload latest version',
      quoteLoadMoreDeals: 'Load more deals',
      quoteLoadingMoreDeals: 'Loading more...',
      quoteRetryDeals: 'Retry',
      quoteCrmOffTitle: 'CRM app is not enabled',
      quoteCrmOffDesc:
        'You can still copy the scrubbed citation below and paste it into your quote.',
      quoteNoDraftTitle: 'No draft quote for this deal',
      quoteNoDraftDesc:
        'Create a draft quote on the deal or copy the scrubbed citation to paste manually.',
      quoteFallbackCopy: 'Copy citation for quote',
      quoteFallbackCopied: 'Copied for quote',
      quoteLoadingDrafts: 'Loading draft quotes...',
      quoteLoadingDetail: 'Loading draft quote details...',
      quoteViewerBlocked: 'Viewer accounts cannot edit quotes.',
      emailDialogTitle: 'Insert citation into Email draft',
      emailDialogDesc:
        'Review and edit the subject and body before copying or opening your email app.',
      emailClientSafeLabel:
        'Client-safe mode (hide internal links & sensitive details)',
      emailClientSafeHintOn:
        'Removes emails, phone numbers, internal UUIDs, internal URLs, and media tickets.',
      emailClientSafeHintOff:
        'Internal teammate mode: appends a clean authenticated meeting link without auth tickets.',
      emailModeSwitchConfirm:
        'Switching mode regenerates the subject and body from the clip, replacing your current edits.',
      emailModeSwitchApply: 'Apply new template',
      emailModeSwitchKeep: 'Keep my edits',
      emailSubjectLabel: 'Email subject',
      emailBodyLabel: 'Email draft body',
      emailManualSendNotice:
        'Ludy never sends emails automatically. Review the draft and copy or open it in your email app.',
      emailCopyButton: 'Copy email draft',
      emailCopiedButton: 'Copied draft',
      emailCopiedLive: 'Copied email draft to clipboard.',
      emailCopyFailedLive: 'Could not copy email draft.',
      emailOpenAppButton: 'Open Email app',
      emailOpenFollowupButton: 'Open meeting follow-up composer',
      emailMailtoTruncatedNotice:
        'Body exceeded mailto URL length limits and was trimmed for the email app link; use Copy to get the full text.',
      emailDefaultSubject: (meetingTitle) => `Meeting clip citation: ${meetingTitle}`,
      emailDefaultIntroClient: 'Hi,\n\nSharing a key excerpt from our recent meeting:',
      emailDefaultIntroInternal: 'Sharing a key excerpt from the meeting:',
      emailInternalLinkLabel: 'Internal meeting link:',
      unnamedMeeting: 'Meeting',
      linkOverflow: (count) => `+${count}`,
    }),
  });

export function getHighlightLibraryCopy(locale: HighlightLibraryLocale): HighlightLibraryCopy {
  return HIGHLIGHT_LIBRARY_COPY[locale];
}

export function getHighlightClipKindLabel(
  kind: MeetingReelClipKindFilter,
  locale: HighlightLibraryLocale,
): string {
  const copy = HIGHLIGHT_LIBRARY_COPY[locale];
  if (kind === 'all') return copy.kindAll;
  if (kind === 'highlight') return copy.kindHighlight;
  return getParsedMarkerCategoryLabel(kind, locale);
}

export function getHighlightClipKindToneClass(kind: HighlightLibraryClipKind): string {
  if (kind === 'highlight') return 'border-border text-foreground';
  return liveMarkerToneClass(kind);
}

/**
 * Infers a canonical 5+1 marker category if the quote starts with a bracketed `[Tag]` prefix,
 * otherwise returns `'highlight'`.
 */
export function inferHighlightClipKind(quote: string): HighlightLibraryClipKind {
  const clean = sanitizeClipText(quote);
  if (clean.startsWith('[')) {
    const parsed = extractLiveMomentMarkers(`[00:00] ${clean}`);
    if (parsed.length > 0 && parsed[0]) {
      return parsed[0].category;
    }
  }
  return 'highlight';
}

function buildCaptionPreview(item: HighlightReelItem, cleanQuote: string): string | null {
  if (!Array.isArray(item.captionSegments) || item.captionSegments.length === 0) return null;
  const quoteLower = cleanQuote.toLocaleLowerCase();
  const lines: string[] = [];
  let totalLen = 0;
  for (const seg of item.captionSegments) {
    const text = sanitizeClipText(seg.text);
    if (text === '') continue;
    if (text.toLocaleLowerCase() === quoteLower) continue;
    const speaker = sanitizeClipText(seg.speakerLabel);
    const formatted = speaker !== '' ? `${speaker}: ${text}` : text;
    if (lines.length > 0 && totalLen + formatted.length > CAPTION_PREVIEW_MAX_CHARS) break;
    lines.push(formatted);
    totalLen += formatted.length + 3;
    if (lines.length >= 2) break;
  }
  if (lines.length === 0) return null;
  return boundTextToMaxUtf16AstralSafe(lines.join(' / '), CAPTION_PREVIEW_MAX_CHARS);
}

function clipTimeMs(iso: string | null): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Builds the unified library clip list by joining `meetings.highlight.listReel` items with `meetings.list`
 * entity links, and optionally appending recorder-owned private live moment markers from `meetings.results.notesGet`.
 */
export function buildHighlightLibraryClips(input: {
  readonly reelItems: readonly HighlightReelItem[];
  readonly meetings: readonly MeetingListItem[];
  readonly privateNotesByMeeting?: ReadonlyMap<string, string> | undefined;
  readonly includePrivateMarkers?: boolean | undefined;
  readonly currentUserId?: string | null | undefined;
}): HighlightLibraryClip[] {
  const meetingById = new Map<string, MeetingListItem>();
  for (const meeting of input.meetings) {
    meetingById.set(meeting.id.toLowerCase(), meeting);
  }

  const out: HighlightLibraryClip[] = [];

  for (const item of input.reelItems) {
    const meeting = meetingById.get(item.meetingId.toLowerCase());
    const cleanQuote = sanitizeClipText(item.quote);
    const cleanSpeaker = sanitizeClipText(item.speakerLabel);
    const cleanTitle = sanitizeClipText(item.meetingTitle) || sanitizeClipText(meeting?.title) || '';
    const startedAt = item.meetingStartedAt ?? meeting?.startedAt ?? meeting?.createdAt ?? null;
    out.push({
      id: item.highlightId,
      source: 'highlight',
      kind: inferHighlightClipKind(cleanQuote),
      isPrivate: false,
      highlightId: item.highlightId,
      meetingId: item.meetingId,
      meetingTitle: cleanTitle,
      meetingStartedAt: startedAt,
      startSeconds: item.startSeconds,
      endSeconds: item.endSeconds,
      clipEndSeconds: item.clipEndSeconds,
      speakerLabel: cleanSpeaker || null,
      quote: cleanQuote,
      captionPreview: buildCaptionPreview(item, cleanQuote),
      mine: item.mine,
      markedBy: sanitizeClipText(item.markedBy) || null,
      hasAudio: item.hasAudio,
      hasVideo: item.hasVideo,
      links: meeting?.links ?? [],
      rawReelItem: item,
    });
  }

  if (input.includePrivateMarkers === true && input.privateNotesByMeeting && input.currentUserId) {
    const normalizedUser = input.currentUserId.trim().toLowerCase();
    for (const meeting of input.meetings) {
      if (meeting.recorderUserId.trim().toLowerCase() !== normalizedUser) continue;
      const body = input.privateNotesByMeeting.get(meeting.id) ?? input.privateNotesByMeeting.get(meeting.id.toLowerCase());
      if (typeof body !== 'string' || body.trim() === '') continue;
      const markers = extractLiveMomentMarkers(body);
      const cleanTitle = sanitizeClipText(meeting.title);
      const startedAt = meeting.startedAt ?? meeting.createdAt ?? null;
      for (const marker of markers) {
        const endSec = Math.min(86_400, marker.seconds + 15);
        out.push({
          id: `marker:${meeting.id}:${marker.id}`,
          source: 'private_marker',
          kind: marker.category,
          isPrivate: true,
          highlightId: null,
          meetingId: meeting.id,
          meetingTitle: cleanTitle,
          meetingStartedAt: startedAt,
          startSeconds: marker.seconds,
          endSeconds: marker.seconds,
          clipEndSeconds: endSec,
          speakerLabel: null,
          quote: marker.note || marker.rawTag,
          captionPreview: null,
          mine: true,
          markedBy: null,
          hasAudio: meeting.hasAudio,
          hasVideo: meeting.hasVideo,
          links: meeting.links ?? [],
        });
      }
    }
  }

  return out.toSorted(
    (a, b) =>
      clipTimeMs(b.meetingStartedAt) - clipTimeMs(a.meetingStartedAt) ||
      a.meetingId.localeCompare(b.meetingId) ||
      a.startSeconds - b.startSeconds ||
      a.id.localeCompare(b.id),
  );
}

/**
 * Merges entity choices from `meetings.list` links with lazily loaded CRM contacts/deals and Projects
 * so users can filter by any readable Customer, Deal, or Project.
 */
export function mergeHighlightEntityOptions(input: {
  readonly meetings: readonly MeetingListItem[];
  readonly contacts?: readonly { readonly id: string; readonly name: string }[] | undefined;
  readonly deals?: readonly { readonly id: string; readonly title: string }[] | undefined;
  readonly projects?: readonly { readonly id: string; readonly name: string }[] | undefined;
}): HighlightEntityOptionsByKind {
  const fromMeetings = entityChoicesOf(input.meetings);

  const mergeList = (
    base: readonly { readonly id: string; readonly name: string; readonly count: number }[],
    extras: readonly { readonly id: string; readonly name: string }[] | undefined,
  ): HighlightEntityOption[] => {
    const map = new Map<string, HighlightEntityOption>();
    for (const item of base) {
      const id = item.id.trim().toLowerCase();
      const name = sanitizeClipText(item.name);
      if (!id || !name) continue;
      map.set(id, { id, name, count: item.count });
    }
    for (const extra of extras ?? []) {
      const id = extra.id.trim().toLowerCase();
      const name = sanitizeClipText(extra.name);
      if (!id || !name || map.has(id)) continue;
      map.set(id, { id, name, count: 0 });
    }
    return [...map.values()]
      .toSorted((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'vi'))
      .slice(0, ENTITY_OPTIONS_MAX);
  };

  return {
    party: mergeList(fromMeetings.parties, input.contacts),
    deal: mergeList(
      fromMeetings.deals,
      input.deals?.map((d) => ({ id: d.id, name: d.title })),
    ),
    project: mergeList(fromMeetings.projects, input.projects),
  };
}

function matchesClipDateRange(
  startedAt: string | null,
  bounds: { readonly from: string; readonly to: string } | null,
): boolean {
  if (bounds === null) return true;
  if (!startedAt) return false;
  const ms = Date.parse(startedAt);
  if (!Number.isFinite(ms)) return false;
  const day = vietnamDate(new Date(ms));
  return day >= bounds.from && day <= bounds.to;
}

function matchesClipKeyword(clip: HighlightLibraryClip, rawQuery: string): boolean {
  const trimmed = sanitizeClipText(rawQuery);
  if (trimmed === '') return true;
  const tokens = trimmed
    .split(/\s+/u)
    .filter((t) => t !== '')
    .slice(0, QUERY_TOKENS_MAX);
  if (tokens.length === 0) return true;

  const haystackRaw = [
    clip.quote,
    clip.captionPreview ?? '',
    clip.speakerLabel ?? '',
    clip.meetingTitle,
    ...clip.links.map((l) => l.name),
  ]
    .join(' ')
    .toLocaleLowerCase();
  const haystackFolded = foldWord(haystackRaw);

  for (const token of tokens) {
    const tokenLower = token.toLocaleLowerCase();
    const tokenFolded = foldWord(token);
    const hit =
      haystackRaw.includes(tokenLower) ||
      (tokenFolded !== '' && haystackFolded.includes(tokenFolded));
    if (!hit) return false;
  }
  return true;
}

function matchesNonKindFilters(
  clip: HighlightLibraryClip,
  filter: HighlightLibraryFilterInput,
  bounds: { readonly from: string; readonly to: string } | null,
  meetingIdSet: ReadonlySet<string> | null,
  options?: HighlightLibraryFilterOptions,
): boolean {
  if (filter.targetKind && filter.targetId) {
    const targetIdLower = filter.targetId.trim().toLowerCase();
    const trustServerHighlightScope =
      options?.serverScopedTargetMatchesHighlights === true && clip.source === 'highlight';
    const inServerScopedMeetings =
      options?.serverScopedMeetingIds?.has(clip.meetingId.trim().toLowerCase()) === true;
    if (!trustServerHighlightScope && !inServerScopedMeetings) {
      const hasLink = clip.links.some(
        (l) => l.kind === filter.targetKind && l.id.trim().toLowerCase() === targetIdLower,
      );
      if (!hasLink) return false;
    }
  } else if (meetingIdSet !== null && meetingIdSet.size > 0) {
    if (!meetingIdSet.has(clip.meetingId.trim().toLowerCase())) return false;
  }

  if (filter.mineOnly === true && !clip.mine) return false;
  if (!matchesClipDateRange(clip.meetingStartedAt, bounds)) return false;
  if (filter.q && !matchesClipKeyword(clip, filter.q)) return false;
  return true;
}

/**
 * Filters highlight library clips by Customer/Deal/Project scope, meetingIds, mineOnly,
 * Vietnam-timezone date range, Vietnamese diacritic-tolerant keyword, and 5+1+highlight marker kind.
 */
export function filterHighlightLibraryClips(
  clips: readonly HighlightLibraryClip[],
  filter: HighlightLibraryFilterInput,
  options?: HighlightLibraryFilterOptions,
): HighlightLibraryClip[] {
  const bounds = meetingDateRangeBounds(filter.range ?? 'all', options?.now);
  const meetingIdSet =
    filter.meetingIds && filter.meetingIds.length > 0
      ? new Set(filter.meetingIds.map((id) => id.trim().toLowerCase()))
      : null;

  return clips.filter((clip) => {
    if (!matchesNonKindFilters(clip, filter, bounds, meetingIdSet, options)) return false;
    if (filter.kind && filter.kind !== 'all' && clip.kind !== filter.kind) return false;
    return true;
  });
}

/** Counts clips per marker kind (and `all`) after applying scope/mine/range/q filters. */
export function countHighlightClipsByKind(
  clips: readonly HighlightLibraryClip[],
  filter: Omit<HighlightLibraryFilterInput, 'kind'>,
  options?: HighlightLibraryFilterOptions,
): HighlightKindCounts {
  const bounds = meetingDateRangeBounds(filter.range ?? 'all', options?.now);
  const meetingIdSet =
    filter.meetingIds && filter.meetingIds.length > 0
      ? new Set(filter.meetingIds.map((id) => id.trim().toLowerCase()))
      : null;

  const counts: Record<MeetingReelClipKindFilter, number> = {
    all: 0,
    decision: 0,
    pricing: 0,
    action: 0,
    risk: 0,
    question: 0,
    important: 0,
    highlight: 0,
  };

  for (const clip of clips) {
    if (!matchesNonKindFilters(clip, filter, bounds, meetingIdSet, options)) continue;
    counts.all += 1;
    counts[clip.kind] += 1;
  }
  return counts;
}

function stripSecretTokens(text: string): string {
  return text
    .replace(BEARER_TOKEN_RE, '')
    .replace(JWT_TOKEN_RE, '')
    .replace(SECRET_KV_RE, '')
    .replace(LUDY_KEY_RE, '');
}

/**
 * Linear-time external citation scrubber: removes media tickets/tokens/JWTs/auth params
 * (including zero-width / BiDi-split tokens), emails, phone numbers, UUIDs, URLs, /api paths,
 * CCCD/MST/STK numbers, control/BiDi chars, and long dashes while preserving `[Đã ẩn ...]` redaction marks.
 */
export function scrubCitationText(raw: string | null | undefined): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  const firstPass = scrubExternalShareText(stripSecretTokens(raw));
  return stripSecretTokens(firstPass)
    .replace(LONG_DASH_RE, '-')
    .replace(/\s+/gu, ' ')
    .trim();
}

/** Pure quote number + revision formatter (avoids coupling meeting-reel bundle to quote-send UI). */
export function formatQuoteNumberLabel(quote: {
  readonly number?: string | null | undefined;
  readonly revision?: number | null | undefined;
}): string {
  if (!quote.number) return '';
  return typeof quote.revision === 'number' && quote.revision > 1
    ? `${quote.number}-R${quote.revision}`
    : quote.number;
}

function formatVietnamDisplayDate(
  iso: string | null | undefined,
  locale: HighlightLibraryLocale,
): string {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const vnDay = vietnamDate(new Date(ms));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(vnDay)) return '';
  if (locale === 'en') return vnDay;
  return `${vnDay.slice(8, 10)}/${vnDay.slice(5, 7)}/${vnDay.slice(0, 4)}`;
}

/**
 * Formats a clean, scrubbed external-safe citation block:
 * `[mm:ss] <Speaker>: "<scrubbed text>"`
 * `(<Scrubbed meeting title>, <Vietnam date>)`
 */
export function formatScrubbedClipCitation(
  clip: Pick<
    HighlightLibraryClip,
    'startSeconds' | 'speakerLabel' | 'quote' | 'meetingTitle' | 'meetingStartedAt'
  >,
  locale: HighlightLibraryLocale = 'vi',
): string {
  const clock = formatMarkerClock(clip.startSeconds);
  const speaker = scrubCitationText(clip.speakerLabel);
  const quote = scrubCitationText(clip.quote);
  const title = scrubCitationText(clip.meetingTitle) || HIGHLIGHT_LIBRARY_COPY[locale].unnamedMeeting;
  const dateStr = formatVietnamDisplayDate(clip.meetingStartedAt, locale);

  const line1 = speaker !== '' ? `${clock} ${speaker}: "${quote}"` : `${clock} "${quote}"`;
  const contextMeta = dateStr !== '' ? `(${title}, ${dateStr})` : `(${title})`;
  return `${line1}\n${contextMeta}`;
}

function preserveExistingMultilineNotes(raw: string | null | undefined): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  // Preserve customer-facing formatting (tabs, ZWJ emoji, punctuation/dashes); only normalize CRLF and drop lone surrogates.
  return raw.replace(/\r\n?/g, '\n').replace(/\p{Cs}/gu, '');
}

function sanitizeCitationMultiline(raw: string | null | undefined): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(UNSAFE_MULTILINE_RE, '')
    .replace(LONG_DASH_RE, '-')
    .normalize('NFC')
    .trim();
}

/**
 * Appends a scrubbed clip citation block onto existing quote `notes` while preserving existing customer-facing text.
 * If the full citation does not fit within `QUOTE_TEXT_MAX`, leaves existing notes untouched and sets `doesNotFit: true`
 * rather than truncating mid-quote or silently dropping the citation.
 */
export function appendCitationToQuoteNotes(
  existingNotes: string | null | undefined,
  citation: string,
  maxChars: number = QUOTE_TEXT_MAX,
): { readonly nextNotes: string; readonly truncated: boolean; readonly doesNotFit: boolean } {
  const preservedExisting = preserveExistingMultilineNotes(existingNotes);
  const cleanCitation = sanitizeCitationMultiline(citation);
  if (cleanCitation === '') {
    return { nextNotes: preservedExisting, truncated: false, doesNotFit: false };
  }
  const combined =
    preservedExisting.trim() !== ''
      ? `${preservedExisting}\n\n${cleanCitation}`
      : cleanCitation;
  if (combined.length <= maxChars) {
    return { nextNotes: combined, truncated: false, doesNotFit: false };
  }
  return { nextNotes: preservedExisting, truncated: false, doesNotFit: true };
}

/**
 * Maps a persisted `QuoteLine` back to `QuoteLineInput` verbatim: never alters prices, quantities,
 * discounts, VAT rates, stock bindings, optional/selected flags, or warranty months, and never uses JS numbers for money.
 */
export function mapQuoteLineToSaveInput(line: QuoteLine): QuoteLineInput {
  if (line.kind === 'text') {
    return {
      kind: 'text',
      description: line.description.trim(),
    };
  }
  const hasDiscount = line.discountPercent !== '' && line.discountPercent !== '0';
  return {
    kind: 'item',
    description: line.description.trim(),
    unit: line.unit !== null && line.unit.trim() !== '' ? line.unit.trim() : null,
    quantity: line.quantity ?? '1',
    unitPrice: line.unitPrice ?? '0',
    ...(hasDiscount ? { discountPercent: line.discountPercent } : {}),
    vatRate: line.vatRate ?? '10%',
    stockItemId: line.stockItemId ?? null,
    ...(line.optional === true ? { optional: true, selected: line.selected ?? true } : {}),
    ...(line.warrantyMonths !== undefined && line.warrantyMonths !== null
      ? { warrantyMonths: line.warrantyMonths }
      : {}),
  };
}

/**
 * Builds the `crm.quotes.save` payload for updating ONLY a draft quote's `notes` field while preserving
 * optimistic `version` lock, all `lines` and Decimal money strings verbatim, `validUntil`, `currency`, and `terms`.
 */
export function buildQuoteNotesSavePayload(quote: Quote, nextNotes: string): QuoteSave {
  const preservedNotes = boundTextToMaxUtf16AstralSafe(
    preserveExistingMultilineNotes(nextNotes),
    QUOTE_TEXT_MAX,
  );
  const parsedCurrency = quote.currency ? zBaseCurrency.safeParse(quote.currency) : null;
  const hasIsoValidUntil =
    typeof quote.validUntil === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(quote.validUntil);
  return {
    quoteId: quote.id,
    version: quote.version,
    ...(hasIsoValidUntil ? { validUntil: quote.validUntil } : {}),
    ...(parsedCurrency?.success ? { currency: parsedCurrency.data } : {}),
    notes: preservedNotes.trim() !== '' ? preservedNotes : null,
    terms: quote.terms ?? null,
    lines: quote.lines.map(mapQuoteLineToSaveInput),
  };
}

/**
 * Builds an editable email draft for a clip:
 * - `clientSafe: true` (default): strictly scrubs PII, UUIDs, URLs, and media tickets; zero internal links.
 * - `clientSafe: false` (internal teammate mode): includes a clean authenticated clip link with zero tickets/tokens.
 */
export function buildClipEmailDraft(input: {
  readonly clip: HighlightLibraryClip;
  readonly locale: HighlightLibraryLocale;
  readonly clientSafe: boolean;
  readonly orgSlug: string;
  readonly origin?: string | undefined;
}): { readonly subject: string; readonly body: string; readonly internalUrl: string } {
  const copy = HIGHLIGHT_LIBRARY_COPY[input.locale];
  const sanitizeInternalNoSecrets = (raw: string | null | undefined): string =>
    stripSecretTokens(sanitizeInternalShareText(raw ?? ''))
      .replace(/\s+/gu, ' ')
      .trim();

  const cleanTitle = input.clientSafe
    ? scrubCitationText(input.clip.meetingTitle) || copy.unnamedMeeting
    : sanitizeInternalNoSecrets(input.clip.meetingTitle) || copy.unnamedMeeting;

  const subject = boundTextToMaxUtf16AstralSafe(
    copy.emailDefaultSubject(cleanTitle).replace(UNSAFE_MAILTO_HEADER_RE, ' ').trim(),
    EMAIL_DRAFT_SUBJECT_MAX,
  );

  const clipParam = formatClipParam(input.clip.startSeconds, input.clip.clipEndSeconds);
  const internalUrl = clipParam
    ? buildInternalClipUrl({
        baseUrl: input.origin
          ? `${input.origin.replace(/\/+$/u, '')}/${encodeURIComponent(input.orgSlug)}/meetings/${encodeURIComponent(input.clip.meetingId)}`
          : undefined,
        orgSlug: input.orgSlug,
        meetingId: input.clip.meetingId,
        startSeconds: input.clip.startSeconds,
        endSeconds: input.clip.clipEndSeconds,
        highlightId: input.clip.highlightId,
      })
    : '';

  if (input.clientSafe) {
    const citation = formatScrubbedClipCitation(input.clip, input.locale);
    const body = boundTextToMaxUtf16AstralSafe(
      `${copy.emailDefaultIntroClient}\n\n${citation}`,
      EMAIL_DRAFT_BODY_MAX,
    );
    return { subject, body, internalUrl: '' };
  }

  const clock = formatMarkerClock(input.clip.startSeconds);
  const speaker = sanitizeInternalNoSecrets(input.clip.speakerLabel);
  const quote = sanitizeInternalNoSecrets(input.clip.quote);
  const dateStr = formatVietnamDisplayDate(input.clip.meetingStartedAt, input.locale);
  const line1 = speaker !== '' ? `${clock} ${speaker}: "${quote}"` : `${clock} "${quote}"`;
  const meta = dateStr !== '' ? `(${cleanTitle}, ${dateStr})` : `(${cleanTitle})`;
  const parts = [copy.emailDefaultIntroInternal, `${line1}\n${meta}`];
  if (internalUrl !== '') {
    parts.push(`${copy.emailInternalLinkLabel} ${internalUrl}`);
  }
  const body = boundTextToMaxUtf16AstralSafe(parts.join('\n\n'), EMAIL_DRAFT_BODY_MAX);
  return { subject, body, internalUrl };
}

/**
 * Builds a CRLF/header-injection-safe, length-capped `mailto:` href for human handoff to the OS email app.
 * Strips all `\r`/`\n`/control/BiDi characters from `to` and `subject` before percent-encoding.
 */
export function buildSafeMailtoHref(input: {
  readonly to?: string | undefined;
  readonly subject: string;
  readonly body: string;
  readonly maxLength?: number | undefined;
}): { readonly href: string; readonly truncated: boolean } {
  const cap =
    typeof input.maxLength === 'number' && Number.isFinite(input.maxLength) && input.maxLength >= 200
      ? Math.floor(input.maxLength)
      : MAILTO_URL_MAX_LENGTH;

  const rawToInput = typeof input.to === 'string' ? input.to : '';
  const hasUnsafeToChars = UNSAFE_MAILTO_HEADER_RE.test(rawToInput);
  const trimmedTo = rawToInput.trim();
  const safeTo = !hasUnsafeToChars && SIMPLE_EMAIL_ADDR_RE.test(trimmedTo) ? trimmedTo : '';
  const safeSubject = boundTextToMaxUtf16AstralSafe(
    input.subject
      .replace(UNSAFE_MAILTO_HEADER_RE, ' ')
      .replace(/\s+/gu, ' ')
      .trim(),
    EMAIL_DRAFT_SUBJECT_MAX,
  );
  const safeBody = sanitizeCitationMultiline(input.body);

  const prefix = `mailto:${encodeURIComponent(safeTo)}?subject=${encodeURIComponent(safeSubject)}&body=`;
  const encodedFullBody = encodeURIComponent(safeBody);
  if (prefix.length + encodedFullBody.length <= cap) {
    return { href: `${prefix}${encodedFullBody}`, truncated: false };
  }

  const remaining = Math.max(0, cap - prefix.length);
  const suffix = encodeURIComponent('...');
  const budget = Math.max(0, remaining - suffix.length);
  let accEncoded = '';
  for (const cp of safeBody) {
    const piece = encodeURIComponent(cp);
    if (accEncoded.length + piece.length > budget) break;
    accEncoded += piece;
  }
  return {
    href: `${prefix}${accEncoded}${accEncoded.length > 0 ? suffix : ''}`,
    truncated: true,
  };
}

/**
 * Selects up to `maxCount` (default 15) newest recorder-owned meeting IDs for opt-in private notes fetching,
 * honoring any active Customer/Deal/Project or `meetingIds` scope before capping.
 */
export function selectRecorderOwnedMeetingIdsForPrivateNotes(
  meetings: readonly MeetingListItem[],
  currentUserId: string | null | undefined,
  maxCount: number = PRIVATE_NOTES_FETCH_MAX,
  scope?: {
    readonly targetKind?: HighlightReelTargetKind | undefined;
    readonly targetId?: string | undefined;
    readonly meetingIds?: readonly string[] | undefined;
    /** True when `meetings` was already filtered server-side by `partyId`/`dealId`/`projectId`. */
    readonly serverScoped?: boolean | undefined;
  },
): string[] {
  if (!currentUserId || currentUserId.trim() === '') return [];
  const normalizedUser = currentUserId.trim().toLowerCase();
  const cap = Math.max(0, Math.min(PRIVATE_NOTES_FETCH_MAX, Math.floor(maxCount)));
  if (cap === 0) return [];

  const targetIdLower = scope?.targetId?.trim().toLowerCase() ?? '';
  const meetingIdSet =
    scope?.meetingIds && scope.meetingIds.length > 0
      ? new Set(scope.meetingIds.map((id) => id.trim().toLowerCase()))
      : null;

  return meetings
    .filter((m) => {
      if (m.recorderUserId.trim().toLowerCase() !== normalizedUser) return false;
      if (scope?.targetKind && targetIdLower !== '' && scope?.serverScoped !== true) {
        return (m.links ?? []).some(
          (l) => l.kind === scope.targetKind && l.id.trim().toLowerCase() === targetIdLower,
        );
      }
      if (meetingIdSet !== null) {
        return meetingIdSet.has(m.id.trim().toLowerCase());
      }
      return true;
    })
    .toSorted(
      (a, b) =>
        clipTimeMs(b.startedAt ?? b.createdAt) - clipTimeMs(a.startedAt ?? a.createdAt) ||
        a.id.localeCompare(b.id),
    )
    .slice(0, cap)
    .map((m) => m.id);
}

/**
 * Fetches recorder-owned private notes with bounded concurrency (default 3) and `AbortSignal` support.
 * Individual meeting errors are ignored cleanly so one inaccessible row never fails the batch.
 */
export async function fetchScopedPrivateNotes(
  meetingIds: readonly string[],
  fetcher: (meetingId: string, signal: AbortSignal) => Promise<{ readonly body: string } | null | undefined>,
  options?: {
    readonly concurrency?: number | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly onFailure?: ((meetingId: string, error: unknown) => void) | undefined;
  },
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (meetingIds.length === 0) return result;
  const controller = new AbortController();
  const externalSignal = options?.signal;
  if (externalSignal?.aborted) return result;
  const onAbort = () => controller.abort();
  externalSignal?.addEventListener('abort', onAbort, { once: true });

  const workerCount = Math.max(
    1,
    Math.min(options?.concurrency ?? PRIVATE_NOTES_CONCURRENCY, meetingIds.length),
  );
  let cursor = 0;

  try {
    const workers = Array.from({ length: workerCount }, async () => {
      while (cursor < meetingIds.length) {
        if (controller.signal.aborted) return;
        const idx = cursor;
        cursor += 1;
        const meetingId = meetingIds[idx];
        if (!meetingId) continue;
        try {
          const notes = await fetcher(meetingId, controller.signal);
          if (controller.signal.aborted) return;
          if (notes && typeof notes.body === 'string' && notes.body.trim() !== '') {
            result.set(meetingId, notes.body);
          }
        } catch (err) {
          if (!controller.signal.aborted) {
            options?.onFailure?.(meetingId, err);
          }
        }
      }
    });
    await Promise.all(workers);
  } finally {
    externalSignal?.removeEventListener('abort', onAbort);
  }

  return result;
}

export function formatLibraryClipRange(startSeconds: number, clipEndSeconds: number): string {
  return `${formatClipTimestamp(startSeconds)} - ${formatClipTimestamp(clipEndSeconds)}`;
}

export { PARSED_LIVE_MARKER_CATEGORIES };
