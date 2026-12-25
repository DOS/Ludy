// SPDX-License-Identifier: AGPL-3.0-only
// Multi-meeting compilation export pack builder (PDF A4 HTML, Markdown, Clean Share) for Customer, Deal, Project,
// or Meetings Hub filter scopes (#12819, ADR-0047).
// 100% deterministic (works with AI off, zero LLM calls): enforces published-only gating, zero raw emails/UUIDs/
// media URLs/tickets, Unicode NFC Vietnamese preservation, bounded concurrency with AbortSignal, recorder-only
// opt-in private moment markers, and XSS-escaped CSP-safe A4 print HTML with Blob print-tab / download fallback.
import {
  templateSections,
  textToSections,
  vietnamDate,
  type ActionItemView,
  type HighlightReelItem,
  type MeetingResults,
  type MeetingSummaryTemplate,
} from '@ludy/kernel-contract';
import { formatHighlightTimestamp } from './highlights.ts';
import { sameOriginStylesheetHrefs } from './intl-statements-print.ts';
import { meetingDateRangeBounds, type MeetingDateRangeFilter } from './meetings-list.ts';
import { dueText, parseVnMoment } from './minutes.ts';
import { foldWord } from './search-fold.ts';

export { sameOriginStylesheetHrefs };

export const COMPILATION_MEETINGS_CAP = 20;
export const COMPILATION_CONCURRENCY = 3;
export const COMPILATION_DATE_RANGES = ['all', '7d', '30d', 'this_month'] as const;

export type CompilationDateRange = MeetingDateRangeFilter;
export type CompilationLocale = 'vi' | 'en';
export type CompilationScopeKind = 'party' | 'deal' | 'project' | 'hub';
export type CompilationMarkerCategory = 'decision' | 'pricing' | 'action' | 'risk' | 'question' | 'important';

export interface CompilationMember {
  readonly userId: string;
  readonly displayName?: string | null | undefined;
  readonly email?: string | null | undefined;
}

export interface CompilationActionItemInput extends ActionItemView {
  readonly taskStatus?: string | null | undefined;
}

export interface CompilationMeetingResultsInput extends Omit<MeetingResults, 'items'> {
  readonly items: readonly CompilationActionItemInput[];
}

export interface CompilationMeetingInput {
  readonly id: string;
  readonly title?: string | null | undefined;
  readonly startedAt?: string | null | undefined;
  readonly createdAt?: string | null | undefined;
  readonly lengthSeconds?: number | null | undefined;
  readonly place?: string | null | undefined;
  readonly summaryTemplate?: MeetingSummaryTemplate | null | undefined;
  readonly results?: CompilationMeetingResultsInput | null | undefined;
  readonly resultsError?: boolean | undefined;
  readonly taskStatuses?: Readonly<Record<string, string | null | undefined>> | undefined;
  readonly notesBody?: string | null | undefined;
  readonly hasLiveMinutesLink?: boolean | undefined;
  readonly publishedMinutesUrl?: string | null | undefined;
}

export interface ParsedCompilationMarker {
  readonly meetingId: string;
  readonly meetingTitle: string;
  readonly meetingDateLabel: string;
  readonly seconds: number;
  readonly timeLabel: string;
  readonly category: CompilationMarkerCategory;
  readonly categoryLabel: string;
  readonly note: string;
}

export interface CompilationSummarySection {
  readonly title: string | null;
  readonly text: string;
}

export interface CompilationMeetingEntry {
  readonly meetingId: string;
  readonly title: string;
  readonly startedAt: string | null;
  readonly dateLabel: string;
  readonly durationLabel: string | null;
  readonly place: string | null;
  readonly hasPublishedSummary: boolean;
  readonly excludedDraftSummary: boolean;
  readonly loadFailed: boolean;
  readonly sections: readonly CompilationSummarySection[];
  readonly decisionsCount: number;
  readonly openActionsCount: number;
  readonly completedActionsCount: number;
  readonly hasLiveMinutesLink: boolean;
  readonly publishedMinutesUrl: string | null;
}

export interface CompilationDecisionEntry {
  readonly meetingId: string;
  readonly meetingTitle: string;
  readonly meetingDateLabel: string;
  readonly text: string;
}

export interface CompilationActionEntry {
  readonly id: string;
  readonly meetingId: string;
  readonly meetingTitle: string;
  readonly meetingDateLabel: string;
  readonly title: string;
  readonly owner: string;
  readonly due: string;
  readonly completed: boolean;
}

export interface CompilationHighlightEntry {
  readonly highlightId: string;
  readonly meetingId: string;
  readonly meetingTitle: string;
  readonly meetingDateLabel: string;
  readonly startSeconds: number;
  readonly timestampLabel: string;
  readonly speaker: string;
  readonly quote: string;
  readonly markedBy: string;
}

export interface CompilationPackKpis {
  readonly meetingsCount: number;
  readonly publishedSummariesCount: number;
  readonly decisionsCount: number;
  readonly openActionsCount: number;
  readonly completedActionsCount: number;
  readonly highlightsCount: number;
  readonly privateMarkersCount: number;
  readonly excludedDraftMeetingsCount: number;
  readonly excludedDraftItemsCount: number;
  readonly failedMeetingsCount: number;
}

export interface MeetingCompilationPack {
  readonly locale: CompilationLocale;
  readonly orgName: string;
  readonly scopeKind: CompilationScopeKind;
  readonly scopeLabel: string;
  readonly scopeTitle: string;
  readonly dateRange: CompilationDateRange;
  readonly dateRangeLabel: string;
  readonly generatedAtLabel: string;
  readonly generatedIsoDay: string;
  readonly cap: number;
  readonly totalMatchingCount: number;
  readonly includedCount: number;
  readonly truncatedCount: number;
  readonly truncated: boolean;
  readonly highlightsTruncated: boolean;
  readonly includePrivateMarkers: boolean;
  readonly includeMinutesLinks: boolean;
  readonly kpis: CompilationPackKpis;
  readonly meetings: readonly CompilationMeetingEntry[];
  readonly decisions: readonly CompilationDecisionEntry[];
  readonly openActions: readonly CompilationActionEntry[];
  readonly completedActions: readonly CompilationActionEntry[];
  readonly highlights: readonly CompilationHighlightEntry[];
  readonly privateMarkers: readonly ParsedCompilationMarker[];
}

export interface BuildMeetingCompilationPackInput {
  readonly locale: CompilationLocale;
  readonly orgName?: string | null | undefined;
  readonly scopeKind: CompilationScopeKind;
  readonly scopeTitle?: string | null | undefined;
  readonly dateRange?: CompilationDateRange | undefined;
  readonly now?: Date | undefined;
  readonly members?: readonly CompilationMember[] | undefined;
  readonly meetings: readonly CompilationMeetingInput[];
  readonly highlights?: readonly HighlightReelItem[] | undefined;
  readonly highlightsTruncated?: boolean | undefined;
  readonly includePrivateMarkers?: boolean | undefined;
  readonly includeMinutesLinks?: boolean | undefined;
  readonly cap?: number | undefined;
}

export interface BuildCompilationPrintHtmlOptions {
  readonly origin?: string | undefined;
  readonly stylesheetHrefs?: readonly string[] | undefined;
  readonly includeInlineFallbackStyle?: boolean | undefined;
}

export interface BuildCleanShareOptions {
  readonly includePrivateMarkers?: boolean | undefined;
  readonly includeMinutesLinks?: boolean | undefined;
}

export interface CompilationExportCopy {
  readonly triggerLabel: string;
  readonly dialogTitle: string;
  readonly dialogDesc: string;
  readonly closeLabel: string;
  readonly docTitle: string;
  readonly publishedOnlyBadge: string;
  readonly scopeLabels: Readonly<Record<CompilationScopeKind, string>>;
  readonly defaultScopeTitles: Readonly<Record<CompilationScopeKind, string>>;
  readonly dateRangeLabel: string;
  readonly dateRangeOptions: Readonly<Record<CompilationDateRange, string>>;
  readonly loadingLabel: string;
  readonly emptyNotice: string;
  readonly partialErrorNotice: (failedCount: number) => string;
  readonly fatalErrorNotice: string;
  readonly retryLabel: string;
  readonly truncationNotice: (included: number, total: number) => string;
  readonly highlightsTruncationNotice: (shown: number) => string;
  readonly excludedDraftsNotice: (draftMeetings: number, draftItems: number) => string;
  readonly kpiMeetings: string;
  readonly kpiDecisions: string;
  readonly kpiOpenActions: string;
  readonly kpiCompletedActions: string;
  readonly kpiHighlights: string;
  readonly kpiPrivateMarkers: string;
  readonly optPrivateMarkersLabel: string;
  readonly optPrivateMarkersHint: string;
  readonly optPrivateMarkersUnavailable: string;
  readonly optMinutesLinksLabel: string;
  readonly optMinutesLinksHint: string;
  readonly previewTabsLabel: string;
  readonly previewTabOverview: string;
  readonly previewTabMarkdown: string;
  readonly previewTabCleanShare: string;
  readonly actionExportPdf: string;
  readonly actionDownloadMd: string;
  readonly actionCopyMd: string;
  readonly actionCopyShare: string;
  readonly statusPdfOpened: string;
  readonly statusPdfFallbackDownloaded: string;
  readonly statusMdDownloaded: string;
  readonly statusMdCopied: string;
  readonly statusShareCopied: string;
  readonly statusCopyFailed: string;
  readonly standalonePrintHint: string;
  readonly aiOffNote: string;
  readonly sectionTimeline: string;
  readonly sectionDecisions: string;
  readonly sectionOpenActions: string;
  readonly sectionCompletedActions: string;
  readonly sectionHighlights: string;
  readonly sectionPrivateMarkers: string;
  readonly sectionMinutesLinks: string;
  readonly emptySummary: string;
  readonly emptyDecisions: string;
  readonly emptyOpenActions: string;
  readonly emptyCompletedActions: string;
  readonly emptyHighlights: string;
  readonly colNo: string;
  readonly colTask: string;
  readonly colOwner: string;
  readonly colDue: string;
  readonly colMeeting: string;
  readonly colTime: string;
  readonly colSpeaker: string;
  readonly colExcerpt: string;
  readonly colCategory: string;
  readonly colNote: string;
  readonly unassigned: string;
  readonly untitledMeeting: string;
  readonly undated: string;
  readonly unknownMember: string;
  readonly unknownSpeaker: string;
  readonly generatedLabel: string;
  readonly rangeMetaLabel: string;
  readonly scopeMetaLabel: string;
  readonly footerGenerated: string;
  readonly footerTimezone: string;
  readonly liveLinkAvailableNote: string;
  readonly shareHeadingPrefix: string;
  readonly sharePrivateStrippedNote: string;
  readonly markerLabels: Readonly<Record<CompilationMarkerCategory, string>>;
}

export const COMPILATION_EXPORT_COPY: Readonly<Record<CompilationLocale, CompilationExportCopy>> = Object.freeze({
  vi: {
    triggerLabel: 'Xuất hồ sơ tổng hợp',
    dialogTitle: 'Xuất hồ sơ tổng hợp nhiều cuộc họp',
    dialogDesc:
      'Tổng hợp tối đa 20 cuộc họp đã chia sẻ thành bản in PDF A4, tệp Markdown hoặc bản chia sẻ gọn cho Zalo và email.',
    closeLabel: 'Đóng hộp thoại xuất hồ sơ tổng hợp',
    docTitle: 'HỒ SƠ TỔNG HỢP CUỘC HỌP',
    publishedOnlyBadge: 'Chỉ nội dung đã chia sẻ',
    scopeLabels: {
      party: 'Khách hàng',
      deal: 'Cơ hội',
      project: 'Dự án',
      hub: 'Danh sách cuộc họp',
    },
    defaultScopeTitles: {
      party: 'Khách hàng đã chọn',
      deal: 'Cơ hội đã chọn',
      project: 'Dự án đã chọn',
      hub: 'Các cuộc họp theo bộ lọc hiện tại',
    },
    dateRangeLabel: 'Khoảng thời gian (UTC+7)',
    dateRangeOptions: {
      all: 'Tất cả thời gian',
      '7d': '7 ngày qua',
      '30d': '30 ngày qua',
      this_month: 'Tháng này',
    },
    loadingLabel: 'Đang tổng hợp biên bản đã chia sẻ...',
    emptyNotice: 'Không có cuộc họp nào khớp bộ lọc và khoảng thời gian đã chọn.',
    partialErrorNotice: (failedCount) =>
      `Không thể tải dữ liệu của ${failedCount} cuộc họp; các cuộc họp còn lại vẫn được tổng hợp đầy đủ.`,
    fatalErrorNotice: 'Không thể tải dữ liệu để tạo hồ sơ tổng hợp lúc này.',
    retryLabel: 'Thử lại',
    truncationNotice: (included, total) =>
      `Đang tổng hợp ${included}/${total} cuộc họp gần nhất (giới hạn tối đa 20 cuộc họp mỗi lần xuất). Thu hẹp khoảng thời gian để xem giai đoạn khác.`,
    highlightsTruncationNotice: (shown) =>
      `Đang hiển thị ${shown} đoạn nổi bật đầu tiên (giới hạn tối đa mỗi lần tổng hợp). Thu hẹp khoảng thời gian để xem thêm đoạn nổi bật khác.`,
    excludedDraftsNotice: (draftMeetings, draftItems) =>
      `Đã tự động loại bỏ nội dung nháp chưa chia sẻ (${draftMeetings} tóm tắt nháp, ${draftItems} đầu việc nháp) để bảo mật.`,
    kpiMeetings: 'Cuộc họp',
    kpiDecisions: 'Quyết định',
    kpiOpenActions: 'Việc đang mở',
    kpiCompletedActions: 'Việc đã xong',
    kpiHighlights: 'Đoạn nổi bật',
    kpiPrivateMarkers: 'Mốc ghi chú riêng',
    optPrivateMarkersLabel: 'Kèm mốc ghi chú riêng của người ghi ([mm:ss] [Nhãn])',
    optPrivateMarkersHint:
      'Chỉ áp dụng cho cuộc họp bạn là người ghi biên bản. Mặc định luôn loại khỏi bản chia sẻ gọn.',
    optPrivateMarkersUnavailable:
      'Bạn không phải người ghi biên bản của các cuộc họp trong gói này nên không có mốc ghi chú riêng.',
    optMinutesLinksLabel: 'Kèm liên kết biên bản đã chia sẻ hiện có (chỉ đọc)',
    optMinutesLinksHint: 'Chỉ kiểm tra liên kết đã bật sẵn, không tự động tạo liên kết chia sẻ mới.',
    previewTabsLabel: 'Chế độ xem trước hồ sơ tổng hợp',
    previewTabOverview: 'Tổng quan',
    previewTabMarkdown: 'Markdown',
    previewTabCleanShare: 'Bản chia sẻ gọn',
    actionExportPdf: 'Xuất PDF (A4)',
    actionDownloadMd: 'Tải Markdown (.md)',
    actionCopyMd: 'Sao chép Markdown',
    actionCopyShare: 'Sao chép bản chia sẻ gọn',
    statusPdfOpened:
      'Đã mở tab in A4. Nhấn Ctrl+P (hoặc Cmd+P trên Mac) rồi chọn "Lưu dưới dạng PDF".',
    statusPdfFallbackDownloaded:
      'Trình duyệt chặn cửa sổ bật lên nên đã tải tệp HTML khổ A4. Mở tệp và nhấn Ctrl+P / Cmd+P để lưu PDF.',
    statusMdDownloaded: 'Đã tải tệp Markdown (.md) với đầy đủ dấu tiếng Việt UTF-8.',
    statusMdCopied: 'Đã sao chép nội dung Markdown vào khay nhớ tạm.',
    statusShareCopied: 'Đã sao chép bản chia sẻ gọn (đã loại bỏ ghi chú riêng tư).',
    statusCopyFailed: 'Trình duyệt không cho phép sao chép tự động. Vui lòng chọn và sao chép thủ công.',
    standalonePrintHint:
      'Nhấn Ctrl+P (hoặc Cmd+P trên Mac), chọn "Lưu dưới dạng PDF" và khổ giấy A4 trong hộp thoại in.',
    aiOffNote: 'Tổng hợp hoàn toàn từ dữ liệu biên bản đã chia sẻ, hoạt động đầy đủ khi tắt AI.',
    sectionTimeline: 'I. DÒNG THỜI GIAN & TÓM TẮT CUỘC HỌP',
    sectionDecisions: 'II. CÁC QUYẾT ĐỊNH CHÍNH',
    sectionOpenActions: 'III. CÔNG VIỆC ĐANG MỞ',
    sectionCompletedActions: 'IV. CÔNG VIỆC ĐÃ HOÀN THÀNH',
    sectionHighlights: 'V. MỤC LỤC ĐOẠN NỔI BẬT',
    sectionPrivateMarkers: 'VI. MỐC GHI CHÚ RIÊNG CỦA NGƯỜI GHI',
    sectionMinutesLinks: 'Liên kết biên bản đã chia sẻ',
    emptySummary: 'Chưa có tóm tắt đã chia sẻ cho cuộc họp này.',
    emptyDecisions: 'Chưa có quyết định đã chia sẻ nào trong giai đoạn này.',
    emptyOpenActions: 'Không có công việc đang mở.',
    emptyCompletedActions: 'Chưa có công việc hoàn thành được ghi nhận.',
    emptyHighlights: 'Chưa có đoạn nổi bật đã chia sẻ nào.',
    colNo: 'STT',
    colTask: 'Nội dung công việc',
    colOwner: 'Người phụ trách',
    colDue: 'Hạn (UTC+7)',
    colMeeting: 'Cuộc họp',
    colTime: 'Thời điểm',
    colSpeaker: 'Người nói',
    colExcerpt: 'Trích đoạn',
    colCategory: 'Phân loại',
    colNote: 'Ghi chú',
    unassigned: 'Chưa phân công',
    untitledMeeting: 'Cuộc họp chưa đặt tên',
    undated: 'Chưa rõ ngày',
    unknownMember: 'Thành viên',
    unknownSpeaker: 'Người tham dự',
    generatedLabel: 'Ngày xuất',
    rangeMetaLabel: 'Giai đoạn',
    scopeMetaLabel: 'Phạm vi',
    footerGenerated: 'Hồ sơ tổng hợp cuộc họp Ludy',
    footerTimezone: 'Múi giờ: Việt Nam (UTC+7)',
    liveLinkAvailableNote: 'Đã có liên kết biên bản công khai đang hoạt động',
    shareHeadingPrefix: 'TỔNG HỢP CUỘC HỌP',
    sharePrivateStrippedNote: 'Bản chia sẻ gọn: chỉ gồm nội dung đã chia sẻ, không kèm ghi chú riêng tư.',
    markerLabels: {
      decision: 'Quyết định',
      pricing: 'Giá/Báo giá',
      action: 'Theo dõi/Việc cần làm',
      risk: 'Rủi ro',
      question: 'Câu hỏi',
      important: 'Quan trọng',
    },
  },
  en: {
    triggerLabel: 'Export Compilation Pack',
    dialogTitle: 'Multi-Meeting Compilation Export Pack',
    dialogDesc:
      'Compile up to 20 published meetings into an A4 PDF print sheet, a UTF-8 Markdown dossier, or a clean Zalo/Email share digest.',
    closeLabel: 'Close compilation export dialog',
    docTitle: 'MEETING COMPILATION PACK',
    publishedOnlyBadge: 'Published content only',
    scopeLabels: {
      party: 'Customer',
      deal: 'Deal',
      project: 'Project',
      hub: 'Meetings Hub',
    },
    defaultScopeTitles: {
      party: 'Selected customer',
      deal: 'Selected deal',
      project: 'Selected project',
      hub: 'Active filtered meetings',
    },
    dateRangeLabel: 'Date range (UTC+7)',
    dateRangeOptions: {
      all: 'All time',
      '7d': 'Last 7 days',
      '30d': 'Last 30 days',
      this_month: 'This month',
    },
    loadingLabel: 'Compiling published meeting records...',
    emptyNotice: 'No meetings match the selected scope and date range.',
    partialErrorNotice: (failedCount) =>
      `Could not load ${failedCount} meeting(s); remaining meetings are included below.`,
    fatalErrorNotice: 'Could not load meeting records for the compilation pack right now.',
    retryLabel: 'Retry',
    truncationNotice: (included, total) =>
      `Showing the ${included} most recent of ${total} matching meetings (capped at 20 per pack). Narrow the date range to export another slice.`,
    highlightsTruncationNotice: (shown) =>
      `Showing the first ${shown} published highlights (capped per compilation). Narrow the date range to inspect additional highlights.`,
    excludedDraftsNotice: (draftMeetings, draftItems) =>
      `Excluded unpublished drafts for privacy (${draftMeetings} draft summaries, ${draftItems} draft action items).`,
    kpiMeetings: 'Meetings',
    kpiDecisions: 'Decisions',
    kpiOpenActions: 'Open actions',
    kpiCompletedActions: 'Completed',
    kpiHighlights: 'Highlights',
    kpiPrivateMarkers: 'Recorder markers',
    optPrivateMarkersLabel: 'Include recorder-only moment markers ([mm:ss] [Tag])',
    optPrivateMarkersHint:
      'Applies only to meetings where you are the recorder. Always omitted from the Clean Share Pack by default.',
    optPrivateMarkersUnavailable:
      'You are not the recorder on any meeting in this pack, so no private markers are available.',
    optMinutesLinksLabel: 'Include existing published minutes links (read-only)',
    optMinutesLinksHint: 'Checks existing live links only and never auto-creates new public links.',
    previewTabsLabel: 'Compilation pack preview mode',
    previewTabOverview: 'Overview',
    previewTabMarkdown: 'Markdown',
    previewTabCleanShare: 'Clean Share',
    actionExportPdf: 'Export PDF (A4)',
    actionDownloadMd: 'Download Markdown (.md)',
    actionCopyMd: 'Copy Markdown',
    actionCopyShare: 'Copy Clean Share',
    statusPdfOpened:
      'Opened A4 print tab. Press Ctrl+P (or Cmd+P on Mac) and choose "Save as PDF".',
    statusPdfFallbackDownloaded:
      'Popup was blocked, so the standalone A4 HTML file was downloaded instead. Open it and print to PDF.',
    statusMdDownloaded: 'Downloaded UTF-8 Markdown (.md) compilation pack.',
    statusMdCopied: 'Copied Markdown compilation pack to clipboard.',
    statusShareCopied: 'Copied Clean Share Pack (private notes stripped).',
    statusCopyFailed: 'Clipboard copy was blocked by the browser. Please select and copy manually.',
    standalonePrintHint:
      'Press Ctrl+P (or Cmd+P on Mac), then choose "Save as PDF" and paper size A4 in your browser print dialog.',
    aiOffNote: 'Built deterministically from published meeting records; works 100% with AI off.',
    sectionTimeline: 'I. TIMELINE & PUBLISHED SUMMARIES',
    sectionDecisions: 'II. KEY DECISIONS',
    sectionOpenActions: 'III. OPEN ACTION ITEMS',
    sectionCompletedActions: 'IV. COMPLETED ACTION ITEMS',
    sectionHighlights: 'V. PUBLISHED HIGHLIGHTS INDEX',
    sectionPrivateMarkers: 'VI. RECORDER-ONLY MOMENT MARKERS',
    sectionMinutesLinks: 'Published minutes links',
    emptySummary: 'No published summary is available for this meeting.',
    emptyDecisions: 'No published decisions recorded in this period.',
    emptyOpenActions: 'No open action items.',
    emptyCompletedActions: 'No completed action items recorded.',
    emptyHighlights: 'No published highlights available.',
    colNo: 'No.',
    colTask: 'Action item',
    colOwner: 'Owner',
    colDue: 'Due (UTC+7)',
    colMeeting: 'Meeting',
    colTime: 'Time',
    colSpeaker: 'Speaker',
    colExcerpt: 'Excerpt',
    colCategory: 'Tag',
    colNote: 'Note',
    unassigned: 'Unassigned',
    untitledMeeting: 'Untitled meeting',
    undated: 'Undated',
    unknownMember: 'Member',
    unknownSpeaker: 'Participant',
    generatedLabel: 'Generated',
    rangeMetaLabel: 'Date range',
    scopeMetaLabel: 'Scope',
    footerGenerated: 'Ludy Meeting Compilation Pack',
    footerTimezone: 'Timezone: Vietnam (UTC+7)',
    liveLinkAvailableNote: 'Published public minutes link is active',
    shareHeadingPrefix: 'MEETING COMPILATION',
    sharePrivateStrippedNote: 'Clean Share Pack: published content only, private notes stripped.',
    markerLabels: {
      decision: 'Decision',
      pricing: 'Pricing/Quote',
      action: 'Action/Follow-up',
      risk: 'Risk',
      question: 'Question',
      important: 'Important',
    },
  },
});

const BLOB_REVOKE_DELAY_MS = 60_000;
const LINE_BREAK_RE = /\r\n?|\u0085|\u2028|\u2029/g;
const UNSAFE_INLINE_RE = /[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u180B-\u180E\u2800\u3164\uFFA0]/gu;
const UNSAFE_MULTILINE_RE = /(?:(?!\n)\p{Cc}|[\p{Cf}\p{Cs}\u034F\u115F\u1160\u180B-\u180E\u2800\u3164\uFFA0])/gu;
const SENSITIVE_QUERY_KEYS = new Set(['ticket', 'token', 'sig', 'signature', 'auth', 'access_token', 'key']);

const MARKER_TAG_ALIASES: Readonly<Record<string, CompilationMarkerCategory>> = Object.freeze({
  decision: 'decision',
  decisions: 'decision',
  'quyet dinh': 'decision',
  chot: 'decision',
  pricing: 'pricing',
  'pricing/deal': 'pricing',
  price: 'pricing',
  quote: 'pricing',
  gia: 'pricing',
  'gia/chot': 'pricing',
  'bao gia': 'pricing',
  action: 'action',
  actions: 'action',
  todo: 'action',
  'to-do': 'action',
  'follow-up': 'action',
  'follow up': 'action',
  followup: 'action',
  'viec can lam': 'action',
  'cong viec': 'action',
  'theo doi': 'action',
  risk: 'risk',
  risks: 'risk',
  'rui ro': 'risk',
  question: 'question',
  questions: 'question',
  'cau hoi': 'question',
  important: 'important',
  'quan trong': 'important',
});

export function resolveCompilationLocale(locale: string | null | undefined): CompilationLocale {
  return locale === 'en' ? 'en' : 'vi';
}

function stripLoneSurrogates(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < raw.length ? raw.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += raw.slice(i, i + 2);
        i += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    out += raw[i]!;
  }
  return out;
}

/** Normalizes inline text to Unicode NFC, stripping C0/C1 controls, BiDi/format/tag chars, and lone surrogates. */
export function sanitizeCompilationInline(raw: string | null | undefined): string {
  if (typeof raw !== 'string' || raw === '') return '';
  return stripLoneSurrogates(raw)
    .replace(LINE_BREAK_RE, ' ')
    .replace(/[\n\t\v\f]/g, ' ')
    .replace(UNSAFE_INLINE_RE, '')
    .replace(/\s+/gu, ' ')
    .normalize('NFC')
    .trim();
}

/** Normalizes multiline text to Unicode NFC, preserving line breaks while stripping unsafe controls/BiDi/surrogates. */
export function sanitizeCompilationMultiline(raw: string | null | undefined): string {
  if (typeof raw !== 'string' || raw === '') return '';
  const cleaned = stripLoneSurrogates(raw)
    .replace(LINE_BREAK_RE, '\n')
    .replace(/[\t\v\f]/g, ' ')
    .replace(UNSAFE_MULTILINE_RE, '')
    .normalize('NFC');
  const lines = cleaned.split('\n').map((line) => line.trimEnd());
  let start = 0;
  while (start < lines.length && lines[start]!.trim() === '') start += 1;
  let end = lines.length - 1;
  while (end >= start && lines[end]!.trim() === '') end -= 1;
  if (start > end) return '';
  return lines.slice(start, end + 1).join('\n').trim();
}

const UUID_INLINE_RE = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g;

function isAsciiHex(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isEmailLocalChar(ch: number): boolean {
  return (
    isAsciiLetter(ch) ||
    (ch >= 48 && ch <= 57) ||
    ch === 46 ||
    ch === 95 ||
    ch === 37 ||
    ch === 43 ||
    ch === 45
  );
}

function isEmailDomainChar(ch: number): boolean {
  return isAsciiLetter(ch) || (ch >= 48 && ch <= 57) || ch === 46 || ch === 45;
}

function isUuidExact(token: string): boolean {
  if (token.length !== 36) return false;
  for (let i = 0; i < 36; i += 1) {
    if (i === 8 || i === 13 || i === 18 || i === 23) {
      if (token.charCodeAt(i) !== 45) return false;
    } else if (!isAsciiHex(token.charCodeAt(i))) {
      return false;
    }
  }
  return true;
}

function isEmailExact(token: string): boolean {
  const at = token.indexOf('@');
  if (at <= 0 || at !== token.lastIndexOf('@') || at === token.length - 1) return false;
  const local = token.slice(0, at);
  const domain = token.slice(at + 1);
  if (domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) return false;
  const lastDot = domain.lastIndexOf('.');
  if (lastDot <= 0 || domain.length - lastDot - 1 < 2) return false;
  for (let i = 0; i < local.length; i += 1) {
    if (!isEmailLocalChar(local.charCodeAt(i))) return false;
  }
  for (let i = 0; i < domain.length; i += 1) {
    if (!isEmailDomainChar(domain.charCodeAt(i))) return false;
  }
  for (let i = lastDot + 1; i < domain.length; i += 1) {
    if (!isAsciiLetter(domain.charCodeAt(i))) return false;
  }
  return true;
}

function isMailtoEmail(token: string): boolean {
  if (!token.toLowerCase().startsWith('mailto:')) return false;
  const rest = token.slice(7);
  const qIndex = rest.indexOf('?');
  const addr = qIndex === -1 ? rest : rest.slice(0, qIndex);
  return isEmailExact(addr);
}

function containsUuid(text: string): boolean {
  if (text.length < 36 || !text.includes('-')) return false;
  UUID_INLINE_RE.lastIndex = 0;
  return UUID_INLINE_RE.test(text);
}

/**
 * Finds the longest valid email span anchored at `at` (starting no earlier than `minLeft`).
 * Handles suffixes glued directly to the TLD (e.g. `mai@example.com-0901234567`, `mai@example.com...word`)
 * in a single linear pass with zero backtracking.
 */
function findEmailSpanAt(
  text: string,
  at: number,
  minLeft: number,
): { readonly left: number; readonly right: number } | null {
  let left = at;
  while (left > minLeft && isEmailLocalChar(text.charCodeAt(left - 1))) left -= 1;
  if (left === at) return null;

  let p = at + 1;
  let labelIndex = 0;
  let bestRight = -1;
  while (p < text.length) {
    const labelStart = p;
    let alphaPrefixEnd = p;
    while (alphaPrefixEnd < text.length && isAsciiLetter(text.charCodeAt(alphaPrefixEnd))) {
      alphaPrefixEnd += 1;
    }
    while (p < text.length) {
      const ch = text.charCodeAt(p);
      if (isAsciiLetter(ch) || (ch >= 48 && ch <= 57) || ch === 45) {
        p += 1;
      } else {
        break;
      }
    }
    if (p === labelStart) break;
    if (labelIndex >= 1) {
      if (alphaPrefixEnd === p && p - labelStart >= 2) {
        bestRight = p;
      } else if (alphaPrefixEnd - labelStart >= 2 && text.charCodeAt(alphaPrefixEnd) === 45) {
        bestRight = alphaPrefixEnd;
      }
    }
    if (p < text.length && text.charCodeAt(p) === 46) {
      p += 1;
      labelIndex += 1;
      continue;
    }
    break;
  }

  if (bestRight === -1) return null;
  const candidate = text.slice(left, bestRight);
  return isEmailExact(candidate) ? { left, right: bestRight } : null;
}

function containsEmail(text: string): boolean {
  if (!text.includes('@')) return false;
  let pos = 0;
  while (pos < text.length) {
    const at = text.indexOf('@', pos);
    if (at === -1) return false;
    if (findEmailSpanAt(text, at, pos) !== null) return true;
    pos = at + 1;
  }
  return false;
}

function hasSensitiveQueryParam(token: string): boolean {
  const qIndex = token.indexOf('?');
  if (qIndex === -1) return false;
  const hashIndex = token.indexOf('#', qIndex + 1);
  const query = hashIndex === -1 ? token.slice(qIndex + 1) : token.slice(qIndex + 1, hashIndex);
  for (const part of query.split('&')) {
    const eq = part.indexOf('=');
    const key = (eq === -1 ? part : part.slice(0, eq)).trim().toLowerCase();
    if (SENSITIVE_QUERY_KEYS.has(key)) return true;
  }
  return false;
}

function isSensitiveUrlOrPath(token: string): boolean {
  const lower = token.toLowerCase();
  const looksUrlOrPath =
    lower.startsWith('http://') ||
    lower.startsWith('https://') ||
    lower.startsWith('/');
  if (!looksUrlOrPath) return false;
  if (lower.includes('/api/media/') || lower.includes('/api/stream/')) return true;
  if (hasSensitiveQueryParam(token)) return true;
  return containsUuid(token) || containsEmail(token);
}

function stripOuterPunctuation(token: string): string {
  let start = 0;
  let end = token.length;
  const isEdge = (ch: string) =>
    ch === '(' ||
    ch === ')' ||
    ch === '[' ||
    ch === ']' ||
    ch === '{' ||
    ch === '}' ||
    ch === '<' ||
    ch === '>' ||
    ch === '"' ||
    ch === "'" ||
    ch === ',' ||
    ch === ';' ||
    ch === ':' ||
    ch === '.' ||
    ch === '!' ||
    ch === '?';
  while (start < end && isEdge(token[start]!)) start += 1;
  while (end > start && isEdge(token[end - 1]!)) end -= 1;
  return token.slice(start, end);
}

function isPathStartBoundary(ch: string): boolean {
  return (
    ch === ':' ||
    ch === '=' ||
    ch === '(' ||
    ch === '<' ||
    ch === '[' ||
    ch === '{' ||
    ch === '"' ||
    ch === "'" ||
    ch === ',' ||
    ch === ';'
  );
}

function isSchemelessHostPrefix(text: string): boolean {
  if (text.length < 3 || !text.includes('.') || text.startsWith('.') || text.endsWith('.')) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (!isEmailDomainChar(text.charCodeAt(i))) return false;
  }
  return true;
}

function trimTrailingSentencePunct(token: string, start: number, end: number): number {
  let e = end;
  while (e > start) {
    const ch = token[e - 1]!;
    if (ch === '.' || ch === '!' || ch === '?' || ch === ':' || ch === ',' || ch === ';') {
      e -= 1;
    } else {
      break;
    }
  }
  return e;
}

function findUrlCandidateEnd(token: string, start: number): number {
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let j = start;
  while (j < token.length) {
    const ch = token[j]!;
    if (ch === '>' || ch === '"' || ch === "'") break;
    if (ch === '(') {
      parenDepth += 1;
    } else if (ch === ')') {
      if (parenDepth === 0) break;
      parenDepth -= 1;
    } else if (ch === '[') {
      bracketDepth += 1;
    } else if (ch === ']') {
      if (bracketDepth === 0) break;
      bracketDepth -= 1;
    } else if (ch === '{') {
      braceDepth += 1;
    } else if (ch === '}') {
      if (braceDepth === 0) break;
      braceDepth -= 1;
    }
    j += 1;
  }
  return trimTrailingSentencePunct(token, start, j);
}

function isWrappedPair(left: string, right: string): boolean {
  return (left === '<' && right === '>') || (left === '(' && right === ')') || (left === '[' && right === ']');
}

function scrubInlineUrlsAndPaths(token: string): string {
  const lower = token.toLowerCase();
  if (!lower.includes('http://') && !lower.includes('https://') && !lower.includes('/')) {
    return token;
  }
  let out = '';
  let i = 0;
  let safeSlashUntil = 0;
  let segStart = 0;

  while (i < token.length) {
    const isHttp = lower.startsWith('http://', i) || lower.startsWith('https://', i);
    const ch = token[i]!;

    if (isHttp) {
      const candEnd = findUrlCandidateEnd(token, i);
      const candidate = token.slice(i, candEnd);
      if (isSensitiveUrlOrPath(candidate)) {
        if (out.length > 0 && candEnd < token.length && isWrappedPair(out[out.length - 1]!, token[candEnd]!)) {
          out = out.slice(0, -1);
          i = candEnd + 1;
        } else {
          i = candEnd;
        }
        segStart = i;
        continue;
      }
      out += candidate;
      i = candEnd;
      segStart = i;
      continue;
    }

    if (ch === '/' && i >= safeSlashUntil) {
      const atBoundary = i === 0 || isPathStartBoundary(token[i - 1]!);
      const isApiPath = lower.startsWith('/api/media/', i) || lower.startsWith('/api/stream/', i);
      const hostPrefix = !atBoundary && !isApiPath ? token.slice(segStart, i) : '';
      const hasHostPrefix = hostPrefix !== '' && isSchemelessHostPrefix(hostPrefix);

      if (atBoundary || isApiPath || hasHostPrefix) {
        const candEnd = findUrlCandidateEnd(token, i);
        const candidate = token.slice(i, candEnd);
        if (isSensitiveUrlOrPath(candidate)) {
          if (hasHostPrefix && out.endsWith(hostPrefix)) {
            out = out.slice(0, out.length - hostPrefix.length);
          }
          if (out.length > 0 && candEnd < token.length && isWrappedPair(out[out.length - 1]!, token[candEnd]!)) {
            out = out.slice(0, -1);
            i = candEnd + 1;
          } else {
            i = candEnd;
          }
          segStart = i;
          continue;
        }
        // Monotonicity: if token.slice(i, candEnd) is not sensitive, no shorter suffix before candEnd can be.
        safeSlashUntil = candEnd;
      }
    }

    out += ch;
    i += 1;
    if (isPathStartBoundary(ch) || ch === '>' || ch === ')' || ch === ']' || ch === '}') {
      segStart = i;
    }
  }
  return out;
}

function scrubInlineEmails(token: string): string {
  if (!token.includes('@')) return token;
  let out = '';
  let pos = 0;
  while (pos < token.length) {
    const at = token.indexOf('@', pos);
    if (at === -1) {
      out += token.slice(pos);
      break;
    }
    const span = findEmailSpanAt(token, at, pos);
    if (span !== null) {
      let { left, right } = span;
      if (left - pos >= 7 && token.slice(left - 7, left).toLowerCase() === 'mailto:') {
        left -= 7;
      }
      if (left > pos && right < token.length && isWrappedPair(token[left - 1]!, token[right]!)) {
        left -= 1;
        right += 1;
      }
      out += token.slice(pos, left);
      pos = right;
      continue;
    }
    out += token.slice(pos, at + 1);
    pos = at + 1;
  }
  return out;
}

function scrubInlineUuids(token: string): string {
  if (token.length < 36 || !token.includes('-')) return token;
  let out = '';
  let pos = 0;
  UUID_INLINE_RE.lastIndex = 0;
  let match = UUID_INLINE_RE.exec(token);
  while (match !== null) {
    let left = match.index;
    let right = left + 36;
    if (left > pos && right < token.length && isWrappedPair(token[left - 1]!, token[right]!)) {
      left -= 1;
      right += 1;
    }
    out += token.slice(pos, left);
    pos = right;
    match = UUID_INLINE_RE.exec(token);
  }
  if (pos === 0) return token;
  out += token.slice(pos);
  return out;
}

function isSensitiveMarkdownTarget(rawTarget: string): boolean {
  let dest = rawTarget.trim();
  if (dest === '') return false;
  if (dest.startsWith('<')) {
    const closeAngle = dest.indexOf('>');
    if (closeAngle !== -1) {
      dest = dest.slice(1, closeAngle).trim();
    }
  } else {
    const ws = dest.search(/\s/);
    if (ws !== -1) {
      dest = dest.slice(0, ws);
    }
  }
  if (dest === '') return false;
  if (dest.toLowerCase().startsWith('mailto:')) return true;
  return (
    isEmailExact(dest) ||
    isUuidExact(dest) ||
    isSensitiveUrlOrPath(dest) ||
    containsEmail(dest) ||
    containsUuid(dest)
  );
}

function skipOptionalMarkdownTitleToCloseParen(line: string, start: number): number {
  let i = start;
  while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1;
  if (i < line.length && (line[i] === '"' || line[i] === "'")) {
    const quote = line[i]!;
    i += 1;
    while (i < line.length) {
      if (line[i] === '\\' && i + 1 < line.length) {
        i += 2;
        continue;
      }
      if (line[i] === quote) {
        i += 1;
        break;
      }
      i += 1;
    }
    while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1;
  }
  return i < line.length && line[i] === ')' ? i : -1;
}

function findMarkdownLinkCloseParen(line: string, start: number): number {
  let i = start;
  while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1;
  if (i < line.length && line[i] === '<') {
    const closeAngle = line.indexOf('>', i + 1);
    if (closeAngle !== -1) {
      const closeAfterAngle = skipOptionalMarkdownTitleToCloseParen(line, closeAngle + 1);
      if (closeAfterAngle !== -1) return closeAfterAngle;
    }
  }

  let depth = 1;
  let opensSeen = 0;
  let firstClose = -1;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === '(') {
      opensSeen += 1;
      if (opensSeen > 8) {
        return firstClose !== -1 ? firstClose : line.indexOf(')', i);
      }
      depth += 1;
    } else if (ch === ')') {
      if (firstClose === -1) firstClose = i;
      depth -= 1;
      if (depth === 0) return i;
    } else if (ch === ' ' || ch === '\t') {
      if (depth === 1) {
        const afterTitle = skipOptionalMarkdownTitleToCloseParen(line, i);
        if (afterTitle !== -1) return afterTitle;
      }
      return firstClose;
    }
    i += 1;
  }
  return firstClose;
}

function scrubPlainLineTokens(line: string): string {
  const tokens = line.split(/[ \t]+/);
  const kept: string[] = [];
  for (const rawToken of tokens) {
    if (rawToken === '') continue;
    const core = stripOuterPunctuation(rawToken);
    if (
      core !== '' &&
      (isEmailExact(core) ||
        isMailtoEmail(core) ||
        isUuidExact(core) ||
        isSensitiveUrlOrPath(core) ||
        isSensitiveUrlOrPath(rawToken))
    ) {
      continue;
    }
    const scrubbed = scrubInlineUuids(scrubInlineEmails(scrubInlineUrlsAndPaths(rawToken)));
    if (scrubbed !== '') {
      kept.push(scrubbed);
    }
  }
  return kept.join(' ').trim();
}

function scrubMarkdownLinks(line: string): string {
  if (!line.includes('](')) return line;
  let out = '';
  let pos = 0;
  while (pos < line.length) {
    const sep = line.indexOf('](', pos);
    if (sep === -1) {
      out += line.slice(pos);
      break;
    }
    let openBracket = -1;
    for (let i = sep - 1; i >= pos; i -= 1) {
      const ch = line[i]!;
      if (ch === '[') {
        openBracket = i;
        break;
      }
      if (ch === ']') break;
    }
    if (openBracket === -1) {
      out += line.slice(pos, sep + 2);
      pos = sep + 2;
      continue;
    }
    const closeParen = findMarkdownLinkCloseParen(line, sep + 2);
    if (closeParen === -1) {
      out += line.slice(pos, sep + 2);
      pos = sep + 2;
      continue;
    }
    const isImage = openBracket > pos && line[openBracket - 1] === '!';
    const linkStart = isImage ? openBracket - 1 : openBracket;
    const label = line.slice(openBracket + 1, sep);
    const target = line.slice(sep + 2, closeParen);

    out += line.slice(pos, linkStart);
    if (isSensitiveMarkdownTarget(target)) {
      const cleanLabel = scrubPlainLineTokens(label);
      if (cleanLabel !== '') {
        out += cleanLabel;
      }
    } else {
      const cleanLabel = scrubPlainLineTokens(label);
      const prefix = isImage ? '!' : '';
      if (cleanLabel === '' && label.trim() !== '') {
        out += target;
      } else {
        out += `${prefix}[${cleanLabel}](${target})`;
      }
    }
    pos = closeParen + 1;
  }
  return out;
}

function scrubLineTokens(line: string): string {
  return scrubPlainLineTokens(scrubMarkdownLinks(line));
}

/** Strips raw email addresses, UUIDs, and media/ticket URLs in linear time O(N) so no PII or tokens leak. */
export function stripSensitiveTokens(raw: string | null | undefined, multiline = false): string {
  const base = multiline ? sanitizeCompilationMultiline(raw) : sanitizeCompilationInline(raw);
  if (base === '') return '';
  if (multiline) {
    return base
      .split('\n')
      .map((line) => scrubLineTokens(line))
      .filter((line) => line !== '')
      .join('\n');
  }
  return scrubLineTokens(base);
}

/** Returns a safe human display name (NFC), rejecting raw emails, UUIDs, or empty values. */
export function safeDisplayName(raw: string | null | undefined): string | null {
  const clean = sanitizeCompilationInline(raw);
  if (clean === '') return null;
  if (isEmailExact(clean) || isUuidExact(clean)) return null;
  const scrubbed = stripSensitiveTokens(clean, false);
  if (scrubbed === '') return null;
  if (scrubbed !== clean) {
    if (!/[\p{L}\p{N}]/u.test(scrubbed)) return null;
    if (scrubbed.endsWith(':') && !scrubbed.includes(' ')) return null;
  }
  return scrubbed;
}

function resolveOwnerDisplayName(
  who: string | null | undefined,
  whoUserId: string | null | undefined,
  memberById: ReadonlyMap<string, CompilationMember>,
  fallback: string,
): string {
  const idKey = sanitizeCompilationInline(whoUserId).toLowerCase();
  if (idKey !== '') {
    const member = memberById.get(idKey);
    const memberName = safeDisplayName(member?.displayName);
    if (memberName !== null) return memberName;
  }
  const direct = safeDisplayName(who);
  if (direct !== null) return direct;
  return fallback;
}

/** Escapes HTML special characters after NFC inline/multiline sanitization. */
export function escapeHtml(raw: string): string {
  return stripLoneSurrogates(raw)
    .normalize('NFC')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** Escapes Markdown table cell values so pipes, newlines, controls, BiDi chars, and HTML tags cannot break tables. */
export function escapeMarkdownCell(raw: string | null | undefined): string {
  const clean = sanitizeCompilationInline(raw);
  if (clean === '') return '-';
  return clean
    .replaceAll('\\', '\\\\')
    .replaceAll('|', '\\|')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

/** Escapes inline Markdown prose outside tables (single line, no stray HTML tags or control/BiDi chars). */
export function escapeMarkdownInline(raw: string | null | undefined): string {
  const clean = sanitizeCompilationInline(raw);
  if (clean === '') return '';
  return clean.replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function hasRawDotSegment(rawPath: string): boolean {
  const pathOnly = rawPath.split(/[?#]/, 1)[0] ?? '';
  for (const segment of pathOnly.split('/')) {
    const lower = segment.toLowerCase();
    if (lower === '..' || lower === '%2e%2e' || lower === '.%2e' || lower === '%2e.') {
      return true;
    }
  }
  return false;
}

/**
 * Validates an optional existing published minutes URL: allows ONLY `https:` URLs (without credentials,
 * dot-segment traversal, or ticket/token query params) or safe same-origin relative paths starting with a single `/`.
 */
export function validatePublishedMinutesUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  // Reject any control, BiDi, format, lone-surrogate, or whitespace smuggling in URLs.
  if (stripLoneSurrogates(trimmed) !== trimmed) return null;
  if (/[\s\p{Cc}\p{Cf}\p{Cs}]/u.test(trimmed)) return null;

  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || trimmed.startsWith('/\\') || trimmed.includes('\\')) return null;
    if (hasRawDotSegment(trimmed)) return null;
    try {
      const parsed = new URL(trimmed, 'https://ludy.invalid');
      if (parsed.origin !== 'https://ludy.invalid') return null;
      const lowerPath = parsed.pathname.toLowerCase();
      if (lowerPath.startsWith('/api/media/') || lowerPath.startsWith('/api/stream/')) return null;
      for (const [k] of parsed.searchParams) {
        if (SENSITIVE_QUERY_KEYS.has(k.toLowerCase())) return null;
      }
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    } catch {
      return null;
    }
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username !== '' || parsed.password !== '') return null;
    if (parsed.hostname === '') return null;
    const schemeSep = trimmed.indexOf('://');
    const pathStart = schemeSep === -1 ? -1 : trimmed.indexOf('/', schemeSep + 3);
    if (pathStart !== -1 && hasRawDotSegment(trimmed.slice(pathStart))) return null;
    const lowerPath = parsed.pathname.toLowerCase();
    if (lowerPath.startsWith('/api/media/') || lowerPath.startsWith('/api/stream/')) return null;
    for (const [k] of parsed.searchParams) {
      if (SENSITIVE_QUERY_KEYS.has(k.toLowerCase())) return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function parseClockSeconds(token: string): number | null {
  const parts = token.split(':');
  if (parts.length !== 2 && parts.length !== 3) return null;
  for (const part of parts) {
    if (part.length === 0 || part.length > 3) return null;
    for (let i = 0; i < part.length; i += 1) {
      const ch = part.charCodeAt(i);
      if (ch < 48 || ch > 57) return null;
    }
  }
  if (parts.length === 2) {
    const minutes = Number(parts[0]);
    const seconds = Number(parts[1]);
    if (!Number.isInteger(minutes) || !Number.isInteger(seconds) || seconds >= 60) return null;
    const total = minutes * 60 + seconds;
    return total >= 0 && total <= 86_400 ? total : null;
  }
  const hours = Number(parts[0]);
  const minutes = Number(parts[1]);
  const seconds = Number(parts[2]);
  if (
    !Number.isInteger(hours) ||
    !Number.isInteger(minutes) ||
    !Number.isInteger(seconds) ||
    minutes >= 60 ||
    seconds >= 60
  ) {
    return null;
  }
  const total = hours * 3600 + minutes * 60 + seconds;
  return total >= 0 && total <= 86_400 ? total : null;
}

function classifyMarkerTag(rawTag: string): CompilationMarkerCategory | null {
  const folded = foldWord(sanitizeCompilationInline(rawTag))
    .replace(/\s+/g, ' ')
    .trim();
  if (folded === '') return null;
  return Object.hasOwn(MARKER_TAG_ALIASES, folded) ? MARKER_TAG_ALIASES[folded]! : null;
}

/**
 * Linear-time, ReDoS-safe parser for recorder-only live moment markers (`[mm:ss] [Tag] note` or
 * `[h:mm:ss] [Tag] note`). Recognizes all 6 canonical tags plus `[Báo giá]` and `[Theo dõi]` aliases.
 */
export function parseCompilationMomentMarkers(
  notesBody: string | null | undefined,
  meetingMeta: {
    readonly meetingId: string;
    readonly meetingTitle: string;
    readonly meetingDateLabel: string;
    readonly locale: CompilationLocale;
  },
): ParsedCompilationMarker[] {
  if (typeof notesBody !== 'string' || notesBody === '') return [];
  const copy = COMPILATION_EXPORT_COPY[meetingMeta.locale];
  const normalized = stripLoneSurrogates(notesBody).replace(LINE_BREAK_RE, '\n');
  const markers: ParsedCompilationMarker[] = [];

  let lineStart = 0;
  while (lineStart <= normalized.length) {
    let lineEnd = normalized.indexOf('\n', lineStart);
    if (lineEnd === -1) lineEnd = normalized.length;
    const rawLine = normalized.slice(lineStart, lineEnd).trim();
    lineStart = lineEnd + 1;
    if (rawLine === '') continue;

    let pos = 0;
    if ((rawLine[0] === '-' || rawLine[0] === '*') && rawLine[1] === ' ') {
      pos = 2;
      while (pos < rawLine.length && rawLine[pos] === ' ') pos += 1;
    }

    if (rawLine[pos] !== '[') continue;
    const closeTime = rawLine.indexOf(']', pos + 1);
    if (closeTime === -1) continue;
    const clockToken = rawLine.slice(pos + 1, closeTime).trim();
    const seconds = parseClockSeconds(clockToken);
    if (seconds === null) continue;

    pos = closeTime + 1;
    while (pos < rawLine.length && rawLine[pos] === ' ') pos += 1;
    if (rawLine[pos] !== '[') continue;
    const closeTag = rawLine.indexOf(']', pos + 1);
    if (closeTag === -1) continue;
    const tagToken = rawLine.slice(pos + 1, closeTag);
    const category = classifyMarkerTag(tagToken);
    if (category === null) continue;

    let rest = rawLine.slice(closeTag + 1).trim();
    if (rest.startsWith(':') || rest.startsWith('-')) {
      rest = rest.slice(1).trim();
    }
    const note = stripSensitiveTokens(rest, false);

    markers.push({
      meetingId: meetingMeta.meetingId,
      meetingTitle: meetingMeta.meetingTitle,
      meetingDateLabel: meetingMeta.meetingDateLabel,
      seconds,
      timeLabel: formatHighlightTimestamp(seconds),
      category,
      categoryLabel: copy.markerLabels[category],
      note,
    });
  }

  return markers;
}

export type ConcurrencySettled<R> =
  | { readonly ok: true; readonly value: R }
  | { readonly ok: false; readonly error: unknown };

/**
 * Runs async work over `items` with a strict concurrency cap (`maxConcurrency`) and cooperative `AbortSignal`
 * cancellation. Preserves input ordering and never starts new items once `signal.aborted` becomes true.
 */
export async function runWithConcurrency<T, R>(
  items: readonly T[],
  maxConcurrency: number,
  worker: (item: T, index: number, signal?: AbortSignal) => Promise<R>,
  signal?: AbortSignal,
): Promise<Array<ConcurrencySettled<R>>> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(Math.floor(maxConcurrency) || 1, items.length));
  const results: Array<ConcurrencySettled<R> | undefined> = Array.from({ length: items.length });
  let cursor = 0;

  const runSlot = async (): Promise<void> => {
    while (cursor < items.length) {
      if (signal?.aborted) return;
      const index = cursor;
      cursor += 1;
      const item = items[index]!;
      try {
        const value = await worker(item, index, signal);
        results[index] = { ok: true, value };
      } catch (error) {
        results[index] = { ok: false, error };
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runSlot()));
  return results.map(
    (entry) => entry ?? ({ ok: false, error: new DOMException('Aborted', 'AbortError') } as const),
  );
}

function meetingTimestampMs(meeting: {
  readonly startedAt?: string | null | undefined;
  readonly createdAt?: string | null | undefined;
}): number {
  const started = typeof meeting.startedAt === 'string' ? Date.parse(meeting.startedAt) : Number.NaN;
  if (Number.isFinite(started)) return started;
  const created = typeof meeting.createdAt === 'string' ? Date.parse(meeting.createdAt) : Number.NaN;
  return Number.isFinite(created) ? created : Number.NEGATIVE_INFINITY;
}

function meetingVnIsoDay(meeting: {
  readonly startedAt?: string | null | undefined;
  readonly createdAt?: string | null | undefined;
}): string | null {
  const moment = parseVnMoment(meeting.startedAt) ?? parseVnMoment(meeting.createdAt);
  if (!moment) return null;
  return `${moment.year}-${moment.month}-${moment.day}`;
}

function formatVnDateTimeLabel(
  startedAt: string | null | undefined,
  createdAt: string | null | undefined,
  undated: string,
): string {
  const moment = parseVnMoment(startedAt) ?? parseVnMoment(createdAt);
  if (!moment) return undated;
  return `${moment.day}/${moment.month}/${moment.year} ${moment.time}`;
}

function formatDurationLabel(seconds: number | null | undefined, locale: CompilationLocale): string | null {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return null;
  const totalMinutes = Math.max(1, Math.round(seconds / 60));
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  if (locale === 'vi') {
    if (hours === 0) return `${mins} phút`;
    return mins === 0 ? `${hours} giờ` : `${hours} giờ ${mins} phút`;
  }
  if (hours === 0) return `${mins} min`;
  return mins === 0 ? `${hours} hr` : `${hours} hr ${mins} min`;
}

/** Filters meetings by Vietnam UTC+7 date range and caps at the N most recent meetings (default 20). */
export function selectMeetingsForCompilation<
  T extends { readonly id: string; readonly startedAt?: string | null | undefined; readonly createdAt?: string | null | undefined },
>(
  meetings: readonly T[],
  dateRange: CompilationDateRange = 'all',
  now: Date = new Date(),
  cap: number = COMPILATION_MEETINGS_CAP,
): {
  readonly matchingCount: number;
  readonly selected: readonly T[];
  readonly truncatedCount: number;
} {
  const safeCap = Math.max(1, Math.min(Math.floor(cap) || COMPILATION_MEETINGS_CAP, COMPILATION_MEETINGS_CAP));
  const bounds = meetingDateRangeBounds(dateRange, now);

  // Deduplicate by normalized meeting id while preserving first occurrence.
  const seenIds = new Set<string>();
  const filtered: T[] = [];
  for (const m of meetings) {
    const cleanId = sanitizeCompilationInline(m.id).toLowerCase();
    if (cleanId === '' || seenIds.has(cleanId)) continue;
    seenIds.add(cleanId);
    if (bounds !== null) {
      const isoDay = meetingVnIsoDay(m);
      if (isoDay === null || isoDay < bounds.from || isoDay > bounds.to) continue;
    }
    filtered.push(m);
  }

  // Pick the newest `safeCap` meetings when exceeding cap, then order chronologically (oldest -> newest) for narrative reading.
  const compareMeetings = (a: T, b: T, dir: 1 | -1): number => {
    const aMs = meetingTimestampMs(a);
    const bMs = meetingTimestampMs(b);
    if (aMs !== bMs) return aMs < bMs ? -dir : dir;
    return a.id.localeCompare(b.id);
  };
  const newestFirst = [...filtered].sort((a, b) => compareMeetings(a, b, -1));
  const capped = newestFirst.slice(0, safeCap);
  const chronological = [...capped].sort((a, b) => compareMeetings(a, b, 1));

  return {
    matchingCount: filtered.length,
    selected: chronological,
    truncatedCount: Math.max(0, filtered.length - chronological.length),
  };
}

function formatGeneratedAtVn(now: Date): { readonly label: string; readonly isoDay: string } {
  const safeNow = now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date();
  const isoDay = vietnamDate(safeNow.toISOString());
  const moment = parseVnMoment(safeNow.toISOString());
  const label = moment
    ? `${moment.day}/${moment.month}/${moment.year} ${moment.time} (UTC+7)`
    : `${isoDay} (UTC+7)`;
  return { label, isoDay };
}

function formatDateRangeDisplay(range: CompilationDateRange, locale: CompilationLocale, now: Date): string {
  const copy = COMPILATION_EXPORT_COPY[locale];
  const baseLabel = copy.dateRangeOptions[range];
  const bounds = meetingDateRangeBounds(range, now);
  if (bounds === null) return baseLabel;
  const fromVn = `${bounds.from.slice(8, 10)}/${bounds.from.slice(5, 7)}/${bounds.from.slice(0, 4)}`;
  const toVn = `${bounds.to.slice(8, 10)}/${bounds.to.slice(5, 7)}/${bounds.to.slice(0, 4)}`;
  return `${baseLabel} (${fromVn} - ${toVn})`;
}

/**
 * Pure deterministic builder for the Multi-Meeting Compilation Export Pack (#12819, ADR-0047).
 * Includes ONLY published summaries, published decisions, published non-dismissed action items, published highlights,
 * and opt-in recorder-only moment markers (strictly when `includePrivateMarkers === true && results.isRecorder === true`).
 */
export function buildMeetingCompilationPack(input: BuildMeetingCompilationPackInput): MeetingCompilationPack {
  const locale = resolveCompilationLocale(input.locale);
  const copy = COMPILATION_EXPORT_COPY[locale];
  const now = input.now instanceof Date && Number.isFinite(input.now.getTime()) ? input.now : new Date();
  const dateRange = input.dateRange ?? 'all';
  const includePrivateMarkers = Boolean(input.includePrivateMarkers);
  const includeMinutesLinks = Boolean(input.includeMinutesLinks);
  const cap = Math.max(1, Math.min(Math.floor(input.cap ?? COMPILATION_MEETINGS_CAP), COMPILATION_MEETINGS_CAP));

  const orgName = stripSensitiveTokens(input.orgName, false) || 'Ludy';
  const scopeTitle = stripSensitiveTokens(input.scopeTitle, false) || copy.defaultScopeTitles[input.scopeKind];
  const { label: generatedAtLabel, isoDay: generatedIsoDay } = formatGeneratedAtVn(now);

  const memberById = new Map<string, CompilationMember>();
  for (const member of input.members ?? []) {
    const key = sanitizeCompilationInline(member.userId).toLowerCase();
    if (key !== '') memberById.set(key, member);
  }

  const selection = selectMeetingsForCompilation(input.meetings, dateRange, now, cap);
  const meetingEntries: CompilationMeetingEntry[] = [];
  const decisions: CompilationDecisionEntry[] = [];
  const openActions: CompilationActionEntry[] = [];
  const completedActions: CompilationActionEntry[] = [];
  const privateMarkers: ParsedCompilationMarker[] = [];

  let publishedSummariesCount = 0;
  let excludedDraftMeetingsCount = 0;
  let excludedDraftItemsCount = 0;
  let failedMeetingsCount = 0;

  const includedMetaById = new Map<
    string,
    { readonly title: string; readonly dateLabel: string; readonly orderIndex: number }
  >();

  selection.selected.forEach((meeting, index) => {
    const meetingId = sanitizeCompilationInline(meeting.id);
    const title = stripSensitiveTokens(meeting.title, false) || copy.untitledMeeting;
    const dateLabel = formatVnDateTimeLabel(meeting.startedAt, meeting.createdAt, copy.undated);
    const durationLabel = formatDurationLabel(meeting.lengthSeconds, locale);
    const place = stripSensitiveTokens(meeting.place, false) || null;
    const results = meeting.results ?? null;
    const loadFailed = Boolean(meeting.resultsError) && results === null;
    if (loadFailed) failedMeetingsCount += 1;

    includedMetaById.set(meetingId.toLowerCase(), { title, dateLabel, orderIndex: index });

    // ADR-0047: NEVER read `results.draft`. Only `results.published` is exportable.
    const published = results?.published ?? null;
    const hasDraftWithoutPublished = results?.draft !== null && results?.draft !== undefined && published === null;
    if (hasDraftWithoutPublished) {
      excludedDraftMeetingsCount += 1;
    }

    const sections: CompilationSummarySection[] = [];
    if (published !== null && typeof published.summary === 'string' && published.summary.trim() !== '') {
      const tpl = meeting.summaryTemplate ?? 'general';
      const parsedSections = textToSections(tpl, published.summary);
      if (parsedSections !== null) {
        const titleByKey = new Map<string, string>();
        for (const def of templateSections(tpl)) {
          titleByKey.set(def.key, def.title);
        }
        for (const sec of parsedSections) {
          const cleanText = stripSensitiveTokens(sec.text, true);
          if (cleanText === '') continue;
          const heading = titleByKey.get(sec.key) ?? null;
          sections.push({ title: heading ? sanitizeCompilationInline(heading) : null, text: cleanText });
        }
      }
      if (sections.length === 0) {
        const fallbackText = stripSensitiveTokens(published.summary, true);
        if (fallbackText !== '') {
          sections.push({ title: null, text: fallbackText });
        }
      }
    }
    const hasPublishedSummary = sections.length > 0;
    if (hasPublishedSummary) publishedSummariesCount += 1;

    let meetingDecisionsCount = 0;
    if (published !== null) {
      for (const rawDecision of published.decisions ?? []) {
        const cleanDecision = stripSensitiveTokens(rawDecision, false);
        if (cleanDecision === '') continue;
        decisions.push({
          meetingId,
          meetingTitle: title,
          meetingDateLabel: dateLabel,
          text: cleanDecision,
        });
        meetingDecisionsCount += 1;
      }
    }

    let meetingOpenCount = 0;
    let meetingCompletedCount = 0;
    for (const item of results?.items ?? []) {
      if (item.stage !== 'published') {
        excludedDraftItemsCount += 1;
        continue;
      }
      if (item.status === 'dismissed') continue;
      const cleanTitle = stripSensitiveTokens(item.title, false);
      if (cleanTitle === '') continue;

      const resolvedTaskStatus = item.taskStatus ?? meeting.taskStatuses?.[item.id] ?? null;
      const completed = resolvedTaskStatus === 'done';
      const owner = resolveOwnerDisplayName(item.who, item.whoUserId, memberById, copy.unassigned);
      const rawDue = dueText(item.whenDate) ?? item.when;
      const due = stripSensitiveTokens(rawDue, false) || '-';

      const entry: CompilationActionEntry = {
        id: sanitizeCompilationInline(item.id),
        meetingId,
        meetingTitle: title,
        meetingDateLabel: dateLabel,
        title: cleanTitle,
        owner,
        due,
        completed,
      };
      if (completed) {
        completedActions.push(entry);
        meetingCompletedCount += 1;
      } else {
        openActions.push(entry);
        meetingOpenCount += 1;
      }
    }

    // Recorder-only private moment markers: strictly require BOTH opt-in AND `results.isRecorder === true`.
    if (includePrivateMarkers && results?.isRecorder === true && typeof meeting.notesBody === 'string') {
      const parsed = parseCompilationMomentMarkers(meeting.notesBody, {
        meetingId,
        meetingTitle: title,
        meetingDateLabel: dateLabel,
        locale,
      });
      privateMarkers.push(...parsed);
    }

    const validatedUrl = includeMinutesLinks ? validatePublishedMinutesUrl(meeting.publishedMinutesUrl) : null;

    meetingEntries.push({
      meetingId,
      title,
      startedAt: meeting.startedAt ?? meeting.createdAt ?? null,
      dateLabel,
      durationLabel,
      place,
      hasPublishedSummary,
      excludedDraftSummary: hasDraftWithoutPublished,
      loadFailed,
      sections,
      decisionsCount: meetingDecisionsCount,
      openActionsCount: meetingOpenCount,
      completedActionsCount: meetingCompletedCount,
      hasLiveMinutesLink: includeMinutesLinks && Boolean(meeting.hasLiveMinutesLink),
      publishedMinutesUrl: validatedUrl,
    });
  });

  // Published highlights strictly scoped to included meetings.
  const highlights: CompilationHighlightEntry[] = [];
  for (const h of input.highlights ?? []) {
    const meetingKey = sanitizeCompilationInline(h.meetingId).toLowerCase();
    const meta = includedMetaById.get(meetingKey);
    if (!meta) continue;
    const quote = stripSensitiveTokens(h.quote, false);
    if (quote === '') continue;
    const startSec = typeof h.startSeconds === 'number' && Number.isFinite(h.startSeconds) && h.startSeconds >= 0 ? h.startSeconds : 0;
    const endSec =
      typeof h.endSeconds === 'number' && Number.isFinite(h.endSeconds) && h.endSeconds > startSec
        ? h.endSeconds
        : null;
    const timestampLabel =
      endSec !== null
        ? `${formatHighlightTimestamp(startSec)} - ${formatHighlightTimestamp(endSec)}`
        : formatHighlightTimestamp(startSec);
    highlights.push({
      highlightId: sanitizeCompilationInline(h.highlightId),
      meetingId: sanitizeCompilationInline(h.meetingId),
      meetingTitle: meta.title,
      meetingDateLabel: meta.dateLabel,
      startSeconds: startSec,
      timestampLabel,
      speaker: safeDisplayName(h.speakerLabel) ?? copy.unknownSpeaker,
      quote,
      markedBy: safeDisplayName(h.markedBy) ?? copy.unknownMember,
    });
  }
  highlights.sort((a, b) => {
    const aOrder = includedMetaById.get(a.meetingId.toLowerCase())?.orderIndex ?? 0;
    const bOrder = includedMetaById.get(b.meetingId.toLowerCase())?.orderIndex ?? 0;
    if (aOrder !== bOrder) return aOrder - bOrder;
    return a.startSeconds - b.startSeconds;
  });

  return {
    locale,
    orgName,
    scopeKind: input.scopeKind,
    scopeLabel: copy.scopeLabels[input.scopeKind],
    scopeTitle,
    dateRange,
    dateRangeLabel: formatDateRangeDisplay(dateRange, locale, now),
    generatedAtLabel,
    generatedIsoDay,
    cap,
    totalMatchingCount: selection.matchingCount,
    includedCount: meetingEntries.length,
    truncatedCount: selection.truncatedCount,
    truncated: selection.truncatedCount > 0,
    highlightsTruncated: Boolean(input.highlightsTruncated),
    includePrivateMarkers,
    includeMinutesLinks,
    kpis: {
      meetingsCount: meetingEntries.length,
      publishedSummariesCount,
      decisionsCount: decisions.length,
      openActionsCount: openActions.length,
      completedActionsCount: completedActions.length,
      highlightsCount: highlights.length,
      privateMarkersCount: privateMarkers.length,
      excludedDraftMeetingsCount,
      excludedDraftItemsCount,
      failedMeetingsCount,
    },
    meetings: meetingEntries,
    decisions,
    openActions,
    completedActions,
    highlights,
    privateMarkers,
  };
}

const STANDALONE_COMPILATION_FALLBACK_CSS = `
@page { size: A4; margin: 16mm 14mm 18mm 14mm; }
body { font-family: 'Be Vietnam Pro', ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif; color: CanvasText; background: Canvas; margin: 0; padding: 20px; font-size: 12.5px; line-height: 1.55; color-scheme: light; }
.mc-pdf-hint { max-width: 210mm; margin: 0 auto 14px; border: 1px dashed color-mix(in srgb, currentColor 32%, transparent); background: color-mix(in srgb, currentColor 3%, Canvas); padding: 8px 12px; border-radius: 6px; font-size: 12px; }
.mc-pdf-sheet { max-width: 210mm; margin: 0 auto; background: Canvas; color: CanvasText; border: 1px solid color-mix(in srgb, currentColor 18%, transparent); border-radius: 8px; padding: 24px 28px; }
.mc-pdf-cover { border-bottom: 2px solid currentColor; padding-bottom: 12px; margin-bottom: 16px; }
.mc-pdf-cover-top { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 8px; }
.mc-pdf-org { font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; margin: 0; }
.mc-pdf-badges { display: flex; flex-wrap: wrap; gap: 6px; }
.mc-pdf-badge { display: inline-flex; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; border: 1px solid color-mix(in srgb, currentColor 28%, transparent); background: color-mix(in srgb, currentColor 4%, Canvas); }
.mc-pdf-doc-title { margin: 0; font-size: 20px; font-weight: 700; letter-spacing: 0.03em; }
.mc-pdf-scope-title { margin: 4px 0 0; font-size: 15px; font-weight: 600; overflow-wrap: anywhere; }
.mc-pdf-meta { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 6px 14px; margin: 12px 0 0; padding: 8px 10px; border: 1px solid color-mix(in srgb, currentColor 18%, transparent); border-radius: 6px; background: color-mix(in srgb, currentColor 3%, Canvas); font-size: 12px; }
.mc-pdf-kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(105px, 1fr)); gap: 8px; margin: 14px 0 16px; }
.mc-pdf-kpi { border: 1px solid color-mix(in srgb, currentColor 20%, transparent); border-radius: 6px; padding: 8px 10px; background: color-mix(in srgb, currentColor 3%, Canvas); }
.mc-pdf-kpi-value { font-size: 18px; font-weight: 700; font-variant-numeric: tabular-nums; margin: 0; }
.mc-pdf-kpi-label { font-size: 11px; color: color-mix(in srgb, CanvasText 72%, Canvas); margin: 2px 0 0; }
.mc-pdf-notice { border: 1px dashed color-mix(in srgb, currentColor 35%, transparent); border-radius: 6px; padding: 8px 12px; margin-bottom: 12px; background: color-mix(in srgb, currentColor 3%, Canvas); font-size: 12px; }
.mc-pdf-section { margin-bottom: 18px; }
.mc-pdf-section-title { font-size: 13px; font-weight: 700; border-bottom: 1px solid color-mix(in srgb, currentColor 28%, transparent); padding-bottom: 4px; margin: 0 0 10px; break-after: avoid; page-break-after: avoid; }
.mc-pdf-meeting-card { border: 1px solid color-mix(in srgb, currentColor 18%, transparent); border-radius: 6px; padding: 10px 12px; margin-bottom: 10px; break-inside: avoid; page-break-inside: avoid; }
.mc-pdf-meeting-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; gap: 8px; margin-bottom: 6px; }
.mc-pdf-meeting-title { margin: 0; font-size: 13.5px; font-weight: 700; overflow-wrap: anywhere; }
.mc-pdf-meeting-date { font-size: 11.5px; font-variant-numeric: tabular-nums; color: color-mix(in srgb, CanvasText 72%, Canvas); }
.mc-pdf-subsection-title { margin: 6px 0 2px; font-size: 12.5px; font-weight: 600; }
.mc-pdf-paragraph { margin: 0 0 6px; white-space: pre-wrap; overflow-wrap: anywhere; }
.mc-pdf-muted { margin: 0; color: color-mix(in srgb, CanvasText 68%, Canvas); font-style: italic; }
.mc-pdf-decisions { margin: 0; padding-left: 20px; }
.mc-pdf-decisions li { margin-bottom: 6px; break-inside: avoid; page-break-inside: avoid; overflow-wrap: anywhere; }
.mc-pdf-table { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: 12px; }
.mc-pdf-table thead { display: table-header-group; }
.mc-pdf-table th, .mc-pdf-table td { border: 1px solid color-mix(in srgb, currentColor 24%, transparent); padding: 6px 8px; text-align: left; vertical-align: top; overflow-wrap: anywhere; }
.mc-pdf-table thead th { background: color-mix(in srgb, currentColor 6%, Canvas); font-weight: 700; }
.mc-pdf-table tr { break-inside: avoid; page-break-inside: avoid; }
.mc-pdf-col-no { width: 42px; text-align: center; font-variant-numeric: tabular-nums; }
.mc-pdf-col-owner { width: 18%; }
.mc-pdf-col-due { width: 15%; font-variant-numeric: tabular-nums; }
.mc-pdf-col-meeting { width: 22%; }
.mc-pdf-col-time { width: 15%; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; font-variant-numeric: tabular-nums; }
.mc-pdf-footer { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 10px; margin-top: 20px; padding-top: 8px; border-top: 1px solid color-mix(in srgb, currentColor 18%, transparent); font-size: 11px; color: color-mix(in srgb, CanvasText 68%, Canvas); }
@media print {
  body { background: Canvas; padding: 0; }
  .mc-pdf-no-print { display: none !important; }
  .mc-pdf-sheet { border: 0; border-radius: 0; padding: 0; max-width: none; }
}
`;

function renderActionTableHtml(
  items: readonly CompilationActionEntry[],
  copy: CompilationExportCopy,
  emptyText: string,
): string {
  if (items.length === 0) {
    return `<p class="mc-pdf-muted">${escapeHtml(emptyText)}</p>`;
  }
  const rows = items
    .map(
      (item, idx) =>
        `<tr><td class="mc-pdf-col-no">${idx + 1}</td><td>${escapeHtml(item.title)}</td><td class="mc-pdf-col-owner">${escapeHtml(item.owner)}</td><td class="mc-pdf-col-due">${escapeHtml(item.due)}</td><td class="mc-pdf-col-meeting">${escapeHtml(item.meetingTitle)} (${escapeHtml(item.meetingDateLabel)})</td></tr>`,
    )
    .join('');
  return `<table class="mc-pdf-table"><thead><tr><th class="mc-pdf-col-no" scope="col">${escapeHtml(copy.colNo)}</th><th scope="col">${escapeHtml(copy.colTask)}</th><th class="mc-pdf-col-owner" scope="col">${escapeHtml(copy.colOwner)}</th><th class="mc-pdf-col-due" scope="col">${escapeHtml(copy.colDue)}</th><th class="mc-pdf-col-meeting" scope="col">${escapeHtml(copy.colMeeting)}</th></tr></thead><tbody>${rows}</tbody></table>`;
}

/**
 * Builds an XSS-escaped, CSP-safe A4 printable HTML document normalized to Unicode NFC.
 * Zero inline `<script>`, zero inline `style="..."` attributes, zero raw hex colors, zero raw emails/UUIDs/media tickets.
 */
export function buildCompilationPrintHtml(
  pack: MeetingCompilationPack,
  options?: BuildCompilationPrintHtmlOptions,
): string {
  const copy = COMPILATION_EXPORT_COPY[pack.locale];
  const filteredLinks =
    typeof options?.origin === 'string' && options.origin.trim() !== ''
      ? sameOriginStylesheetHrefs(options.stylesheetHrefs ?? [], options.origin)
      : [];
  const useInlineFallback = options?.includeInlineFallbackStyle ?? filteredLinks.length === 0;
  const cspContent = useInlineFallback
    ? "default-src 'none'; style-src 'self' 'unsafe-inline'; font-src 'self'"
    : "default-src 'none'; style-src 'self'; font-src 'self'";
  const linkTags = filteredLinks.map((href) => `<link rel="stylesheet" href="${escapeHtml(href)}">`).join('\n');

  const kpiCards: Array<{ readonly label: string; readonly value: number }> = [
    { label: copy.kpiMeetings, value: pack.kpis.meetingsCount },
    { label: copy.kpiDecisions, value: pack.kpis.decisionsCount },
    { label: copy.kpiOpenActions, value: pack.kpis.openActionsCount },
    { label: copy.kpiCompletedActions, value: pack.kpis.completedActionsCount },
    { label: copy.kpiHighlights, value: pack.kpis.highlightsCount },
  ];
  if (pack.includePrivateMarkers) {
    kpiCards.push({ label: copy.kpiPrivateMarkers, value: pack.kpis.privateMarkersCount });
  }
  const kpiHtml = kpiCards
    .map(
      (card) =>
        `<div class="mc-pdf-kpi"><p class="mc-pdf-kpi-value">${card.value}</p><p class="mc-pdf-kpi-label">${escapeHtml(card.label)}</p></div>`,
    )
    .join('');

  const notices: string[] = [];
  if (pack.truncated) {
    notices.push(`<div class="mc-pdf-notice" role="status">${escapeHtml(copy.truncationNotice(pack.includedCount, pack.totalMatchingCount))}</div>`);
  }
  if (pack.highlightsTruncated) {
    notices.push(
      `<div class="mc-pdf-notice" role="status">${escapeHtml(copy.highlightsTruncationNotice(pack.kpis.highlightsCount))}</div>`,
    );
  }
  if (pack.kpis.excludedDraftMeetingsCount > 0 || pack.kpis.excludedDraftItemsCount > 0) {
    notices.push(
      `<div class="mc-pdf-notice" role="status">${escapeHtml(copy.excludedDraftsNotice(pack.kpis.excludedDraftMeetingsCount, pack.kpis.excludedDraftItemsCount))}</div>`,
    );
  }
  if (pack.kpis.failedMeetingsCount > 0) {
    notices.push(
      `<div class="mc-pdf-notice" role="status">${escapeHtml(copy.partialErrorNotice(pack.kpis.failedMeetingsCount))}</div>`,
    );
  }

  const timelineHtml =
    pack.meetings.length === 0
      ? `<p class="mc-pdf-muted">${escapeHtml(copy.emptyNotice)}</p>`
      : pack.meetings
          .map((meeting) => {
            const metaParts = [meeting.dateLabel];
            if (meeting.durationLabel) metaParts.push(meeting.durationLabel);
            if (meeting.place) metaParts.push(meeting.place);
            const body =
              meeting.sections.length === 0
                ? `<p class="mc-pdf-muted">${escapeHtml(copy.emptySummary)}</p>`
                : meeting.sections
                    .map((sec) => {
                      const heading = sec.title
                        ? `<h4 class="mc-pdf-subsection-title">${escapeHtml(sec.title)}</h4>`
                        : '';
                      return `${heading}<p class="mc-pdf-paragraph">${escapeHtml(sec.text)}</p>`;
                    })
                    .join('');
            const linkHtml =
              pack.includeMinutesLinks && meeting.publishedMinutesUrl
                ? `<p class="mc-pdf-muted">${escapeHtml(copy.sectionMinutesLinks)}: ${escapeHtml(meeting.publishedMinutesUrl)}</p>`
                : pack.includeMinutesLinks && meeting.hasLiveMinutesLink
                  ? `<p class="mc-pdf-muted">${escapeHtml(copy.sectionMinutesLinks)}: ${escapeHtml(copy.liveLinkAvailableNote)}</p>`
                  : '';
            return `<article class="mc-pdf-meeting-card"><div class="mc-pdf-meeting-head"><h3 class="mc-pdf-meeting-title">${escapeHtml(meeting.title)}</h3><span class="mc-pdf-meeting-date">${escapeHtml(metaParts.join(' · '))}</span></div>${body}${linkHtml}</article>`;
          })
          .join('');

  const decisionsHtml =
    pack.decisions.length === 0
      ? `<p class="mc-pdf-muted">${escapeHtml(copy.emptyDecisions)}</p>`
      : `<ul class="mc-pdf-decisions">${pack.decisions
          .map(
            (d) =>
              `<li><strong>${escapeHtml(d.meetingTitle)} (${escapeHtml(d.meetingDateLabel)}):</strong> ${escapeHtml(d.text)}</li>`,
          )
          .join('')}</ul>`;

  const highlightsHtml =
    pack.highlights.length === 0
      ? `<p class="mc-pdf-muted">${escapeHtml(copy.emptyHighlights)}</p>`
      : `<table class="mc-pdf-table"><thead><tr><th class="mc-pdf-col-time" scope="col">${escapeHtml(copy.colTime)}</th><th class="mc-pdf-col-owner" scope="col">${escapeHtml(copy.colSpeaker)}</th><th scope="col">${escapeHtml(copy.colExcerpt)}</th><th class="mc-pdf-col-meeting" scope="col">${escapeHtml(copy.colMeeting)}</th></tr></thead><tbody>${pack.highlights
          .map(
            (h) =>
              `<tr><td class="mc-pdf-col-time">${escapeHtml(h.timestampLabel)}</td><td class="mc-pdf-col-owner">${escapeHtml(h.speaker)}</td><td>${escapeHtml(h.quote)}</td><td class="mc-pdf-col-meeting">${escapeHtml(h.meetingTitle)} (${escapeHtml(h.meetingDateLabel)})</td></tr>`,
          )
          .join('')}</tbody></table>`;

  const privateMarkersSectionHtml =
    pack.includePrivateMarkers && pack.privateMarkers.length > 0
      ? `<section class="mc-pdf-section" data-testid="compilation-pdf-private-markers">
  <h2 class="mc-pdf-section-title">${escapeHtml(copy.sectionPrivateMarkers)}</h2>
  <table class="mc-pdf-table">
    <thead>
      <tr>
        <th class="mc-pdf-col-time" scope="col">${escapeHtml(copy.colTime)}</th>
        <th class="mc-pdf-col-owner" scope="col">${escapeHtml(copy.colCategory)}</th>
        <th scope="col">${escapeHtml(copy.colNote)}</th>
        <th class="mc-pdf-col-meeting" scope="col">${escapeHtml(copy.colMeeting)}</th>
      </tr>
    </thead>
    <tbody>
      ${pack.privateMarkers
        .map(
          (m) =>
            `<tr><td class="mc-pdf-col-time">${escapeHtml(m.timeLabel)}</td><td class="mc-pdf-col-owner">${escapeHtml(m.categoryLabel)}</td><td>${escapeHtml(m.note || '-')}</td><td class="mc-pdf-col-meeting">${escapeHtml(m.meetingTitle)} (${escapeHtml(m.meetingDateLabel)})</td></tr>`,
        )
        .join('')}
    </tbody>
  </table>
</section>`
      : '';

  return `<!DOCTYPE html>
<html lang="${escapeHtml(pack.locale)}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${cspContent}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="light">
<title>${escapeHtml(copy.docTitle)} - ${escapeHtml(pack.scopeTitle)}</title>
${linkTags}
${useInlineFallback ? `<style>${STANDALONE_COMPILATION_FALLBACK_CSS}</style>` : ''}
</head>
<body class="mc-pdf-standalone-body">
<div class="mc-pdf-hint mc-pdf-no-print">${escapeHtml(copy.standalonePrintHint)}</div>
<article class="mc-pdf-sheet" lang="${escapeHtml(pack.locale)}">
  <header class="mc-pdf-cover">
    <div class="mc-pdf-cover-top">
      <p class="mc-pdf-org">${escapeHtml(pack.orgName)}</p>
      <div class="mc-pdf-badges">
        <span class="mc-pdf-badge">${escapeHtml(pack.scopeLabel)}</span>
        <span class="mc-pdf-badge">${escapeHtml(copy.publishedOnlyBadge)}</span>
      </div>
    </div>
    <h1 class="mc-pdf-doc-title">${escapeHtml(copy.docTitle)}</h1>
    <p class="mc-pdf-scope-title">${escapeHtml(pack.scopeTitle)}</p>
    <div class="mc-pdf-meta">
      <div><strong>${escapeHtml(copy.scopeMetaLabel)}:</strong> ${escapeHtml(pack.scopeLabel)} · ${escapeHtml(pack.scopeTitle)}</div>
      <div><strong>${escapeHtml(copy.rangeMetaLabel)}:</strong> ${escapeHtml(pack.dateRangeLabel)}</div>
      <div><strong>${escapeHtml(copy.generatedLabel)}:</strong> ${escapeHtml(pack.generatedAtLabel)}</div>
    </div>
  </header>
  <section class="mc-pdf-kpis" aria-label="KPI">${kpiHtml}</section>
  ${notices.join('\n')}
  <section class="mc-pdf-section">
    <h2 class="mc-pdf-section-title">${escapeHtml(copy.sectionTimeline)}</h2>
    ${timelineHtml}
  </section>
  <section class="mc-pdf-section">
    <h2 class="mc-pdf-section-title">${escapeHtml(copy.sectionDecisions)}</h2>
    ${decisionsHtml}
  </section>
  <section class="mc-pdf-section">
    <h2 class="mc-pdf-section-title">${escapeHtml(copy.sectionOpenActions)}</h2>
    ${renderActionTableHtml(pack.openActions, copy, copy.emptyOpenActions)}
  </section>
  <section class="mc-pdf-section">
    <h2 class="mc-pdf-section-title">${escapeHtml(copy.sectionCompletedActions)}</h2>
    ${renderActionTableHtml(pack.completedActions, copy, copy.emptyCompletedActions)}
  </section>
  <section class="mc-pdf-section">
    <h2 class="mc-pdf-section-title">${escapeHtml(copy.sectionHighlights)}</h2>
    ${highlightsHtml}
  </section>
  ${privateMarkersSectionHtml}
  <footer class="mc-pdf-footer">
    <span>${escapeHtml(copy.footerGenerated)}</span>
    <span>${escapeHtml(copy.footerTimezone)}</span>
  </footer>
</article>
</body>
</html>`;
}

function renderActionTableMarkdown(
  items: readonly CompilationActionEntry[],
  copy: CompilationExportCopy,
  emptyText: string,
): string {
  if (items.length === 0) return `_${escapeMarkdownInline(emptyText)}_`;
  const header = `| ${escapeMarkdownCell(copy.colNo)} | ${escapeMarkdownCell(copy.colTask)} | ${escapeMarkdownCell(copy.colOwner)} | ${escapeMarkdownCell(copy.colDue)} | ${escapeMarkdownCell(copy.colMeeting)} |`;
  const sep = '| --- | --- | --- | --- | --- |';
  const rows = items.map(
    (item, idx) =>
      `| ${idx + 1} | ${escapeMarkdownCell(item.title)} | ${escapeMarkdownCell(item.owner)} | ${escapeMarkdownCell(item.due)} | ${escapeMarkdownCell(`${item.meetingTitle} (${item.meetingDateLabel})`)} |`,
  );
  return [header, sep, ...rows].join('\n');
}

/** Builds a clean UTF-8 Unicode NFC Markdown dossier with pipe/newline/BiDi/control-safe tables. */
export function buildCompilationMarkdown(pack: MeetingCompilationPack): string {
  const copy = COMPILATION_EXPORT_COPY[pack.locale];
  const lines: string[] = [];

  lines.push(`# ${escapeMarkdownInline(copy.docTitle)}: ${escapeMarkdownInline(pack.scopeTitle)}`);
  lines.push('');
  lines.push(`- **${escapeMarkdownInline(copy.scopeMetaLabel)}:** ${escapeMarkdownInline(pack.scopeLabel)} (${escapeMarkdownInline(pack.orgName)})`);
  lines.push(`- **${escapeMarkdownInline(copy.rangeMetaLabel)}:** ${escapeMarkdownInline(pack.dateRangeLabel)}`);
  lines.push(`- **${escapeMarkdownInline(copy.generatedLabel)}:** ${escapeMarkdownInline(pack.generatedAtLabel)}`);
  lines.push(
    `- **KPI:** ${pack.kpis.meetingsCount} ${escapeMarkdownInline(copy.kpiMeetings.toLowerCase())} | ${pack.kpis.decisionsCount} ${escapeMarkdownInline(copy.kpiDecisions.toLowerCase())} | ${pack.kpis.openActionsCount} ${escapeMarkdownInline(copy.kpiOpenActions.toLowerCase())} | ${pack.kpis.completedActionsCount} ${escapeMarkdownInline(copy.kpiCompletedActions.toLowerCase())} | ${pack.kpis.highlightsCount} ${escapeMarkdownInline(copy.kpiHighlights.toLowerCase())}`,
  );

  if (pack.truncated) {
    lines.push('');
    lines.push(`> ${escapeMarkdownInline(copy.truncationNotice(pack.includedCount, pack.totalMatchingCount))}`);
  }
  if (pack.highlightsTruncated) {
    lines.push('');
    lines.push(`> ${escapeMarkdownInline(copy.highlightsTruncationNotice(pack.kpis.highlightsCount))}`);
  }
  if (pack.kpis.excludedDraftMeetingsCount > 0 || pack.kpis.excludedDraftItemsCount > 0) {
    lines.push('');
    lines.push(
      `> ${escapeMarkdownInline(copy.excludedDraftsNotice(pack.kpis.excludedDraftMeetingsCount, pack.kpis.excludedDraftItemsCount))}`,
    );
  }
  if (pack.kpis.failedMeetingsCount > 0) {
    lines.push('');
    lines.push(`> ${escapeMarkdownInline(copy.partialErrorNotice(pack.kpis.failedMeetingsCount))}`);
  }

  lines.push('');
  lines.push(`## ${escapeMarkdownInline(copy.sectionTimeline)}`);
  lines.push('');
  if (pack.meetings.length === 0) {
    lines.push(`_${escapeMarkdownInline(copy.emptyNotice)}_`);
  } else {
    for (const meeting of pack.meetings) {
      const meta = [meeting.dateLabel, meeting.durationLabel, meeting.place].filter(Boolean).join(' · ');
      lines.push(`### ${escapeMarkdownInline(meeting.title)} (${escapeMarkdownInline(meta)})`);
      lines.push('');
      if (meeting.sections.length === 0) {
        lines.push(`_${escapeMarkdownInline(copy.emptySummary)}_`);
      } else {
        for (const sec of meeting.sections) {
          if (sec.title) {
            lines.push(`**${escapeMarkdownInline(sec.title)}**`);
          }
          for (const paraLine of sec.text.split('\n')) {
            const cleanLine = escapeMarkdownInline(paraLine);
            if (cleanLine !== '') lines.push(cleanLine);
          }
          lines.push('');
        }
      }
      if (pack.includeMinutesLinks && meeting.publishedMinutesUrl) {
        lines.push(`- ${escapeMarkdownInline(copy.sectionMinutesLinks)}: ${escapeMarkdownInline(meeting.publishedMinutesUrl)}`);
        lines.push('');
      } else if (pack.includeMinutesLinks && meeting.hasLiveMinutesLink) {
        lines.push(`- ${escapeMarkdownInline(copy.sectionMinutesLinks)}: ${escapeMarkdownInline(copy.liveLinkAvailableNote)}`);
        lines.push('');
      }
    }
  }

  lines.push('');
  lines.push(`## ${escapeMarkdownInline(copy.sectionDecisions)}`);
  lines.push('');
  if (pack.decisions.length === 0) {
    lines.push(`_${escapeMarkdownInline(copy.emptyDecisions)}_`);
  } else {
    for (const d of pack.decisions) {
      lines.push(
        `- **${escapeMarkdownInline(d.meetingTitle)} (${escapeMarkdownInline(d.meetingDateLabel)}):** ${escapeMarkdownInline(d.text)}`,
      );
    }
  }

  lines.push('');
  lines.push(`## ${escapeMarkdownInline(copy.sectionOpenActions)}`);
  lines.push('');
  lines.push(renderActionTableMarkdown(pack.openActions, copy, copy.emptyOpenActions));

  lines.push('');
  lines.push(`## ${escapeMarkdownInline(copy.sectionCompletedActions)}`);
  lines.push('');
  lines.push(renderActionTableMarkdown(pack.completedActions, copy, copy.emptyCompletedActions));

  lines.push('');
  lines.push(`## ${escapeMarkdownInline(copy.sectionHighlights)}`);
  lines.push('');
  if (pack.highlights.length === 0) {
    lines.push(`_${escapeMarkdownInline(copy.emptyHighlights)}_`);
  } else {
    lines.push(
      `| ${escapeMarkdownCell(copy.colTime)} | ${escapeMarkdownCell(copy.colSpeaker)} | ${escapeMarkdownCell(copy.colExcerpt)} | ${escapeMarkdownCell(copy.colMeeting)} |`,
    );
    lines.push('| --- | --- | --- | --- |');
    for (const h of pack.highlights) {
      lines.push(
        `| ${escapeMarkdownCell(h.timestampLabel)} | ${escapeMarkdownCell(h.speaker)} | ${escapeMarkdownCell(h.quote)} | ${escapeMarkdownCell(`${h.meetingTitle} (${h.meetingDateLabel})`)} |`,
      );
    }
  }

  if (pack.includePrivateMarkers && pack.privateMarkers.length > 0) {
    lines.push('');
    lines.push(`## ${escapeMarkdownInline(copy.sectionPrivateMarkers)}`);
    lines.push('');
    lines.push(
      `| ${escapeMarkdownCell(copy.colTime)} | ${escapeMarkdownCell(copy.colCategory)} | ${escapeMarkdownCell(copy.colNote)} | ${escapeMarkdownCell(copy.colMeeting)} |`,
    );
    lines.push('| --- | --- | --- | --- |');
    for (const m of pack.privateMarkers) {
      lines.push(
        `| ${escapeMarkdownCell(m.timeLabel)} | ${escapeMarkdownCell(m.categoryLabel)} | ${escapeMarkdownCell(m.note || '-')} | ${escapeMarkdownCell(`${m.meetingTitle} (${m.meetingDateLabel})`)} |`,
      );
    }
  }

  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`;
}

/**
 * Builds a clean Zalo / Email share digest normalized to Unicode NFC.
 * Private notes and recorder moment markers are ALWAYS stripped by default (even if enabled for PDF/Markdown).
 * Optional existing published `minutesLink` URLs are included only when validated (`https:` or safe same-origin path).
 */
export function buildCompilationCleanShareText(
  pack: MeetingCompilationPack,
  options?: BuildCleanShareOptions,
): string {
  const copy = COMPILATION_EXPORT_COPY[pack.locale];
  const allowMinutesLinks = options?.includeMinutesLinks ?? pack.includeMinutesLinks;
  // Clean Share Pack omits private notes & recorder moment markers by default regardless of pack.includePrivateMarkers.
  const includeMarkersExplicit = options?.includePrivateMarkers === true && pack.includePrivateMarkers;

  const lines: string[] = [];
  lines.push(`${copy.shareHeadingPrefix}: ${pack.scopeTitle}`);
  lines.push(`${copy.scopeMetaLabel}: ${pack.scopeLabel} · ${pack.orgName}`);
  lines.push(`${copy.rangeMetaLabel}: ${pack.dateRangeLabel}`);
  lines.push(
    `${copy.kpiMeetings}: ${pack.kpis.meetingsCount} | ${copy.kpiDecisions}: ${pack.kpis.decisionsCount} | ${copy.kpiOpenActions}: ${pack.kpis.openActionsCount} | ${copy.kpiCompletedActions}: ${pack.kpis.completedActionsCount}`,
  );
  if (pack.truncated) {
    lines.push(copy.truncationNotice(pack.includedCount, pack.totalMatchingCount));
  }
  lines.push('');

  lines.push(copy.sectionDecisions);
  if (pack.decisions.length === 0) {
    lines.push(`- ${copy.emptyDecisions}`);
  } else {
    for (const d of pack.decisions) {
      lines.push(`- [${d.meetingDateLabel}] ${d.text}`);
    }
  }
  lines.push('');

  lines.push(copy.sectionOpenActions);
  if (pack.openActions.length === 0) {
    lines.push(`- ${copy.emptyOpenActions}`);
  } else {
    for (const item of pack.openActions) {
      lines.push(`- [ ] ${item.title} (${item.owner}, ${item.due}) [${item.meetingTitle}]`);
    }
  }
  lines.push('');

  if (pack.completedActions.length > 0) {
    lines.push(copy.sectionCompletedActions);
    for (const item of pack.completedActions) {
      lines.push(`- [x] ${item.title} (${item.owner}) [${item.meetingTitle}]`);
    }
    lines.push('');
  }

  lines.push(copy.sectionTimeline);
  if (pack.meetings.length === 0) {
    lines.push(`- ${copy.emptyNotice}`);
  } else {
    for (const m of pack.meetings) {
      const firstLine = m.sections[0]?.text.split('\n')[0] ?? copy.emptySummary;
      const chars = Array.from(firstLine);
      const snippet = chars.length > 220 ? `${chars.slice(0, 217).join('')}...` : firstLine;
      lines.push(`- ${m.dateLabel} | ${m.title}: ${snippet}`);
    }
  }

  if (allowMinutesLinks) {
    const linkLines: string[] = [];
    for (const m of pack.meetings) {
      const safeUrl = validatePublishedMinutesUrl(m.publishedMinutesUrl);
      if (safeUrl !== null) {
        linkLines.push(`- ${m.title}: ${safeUrl}`);
      } else if (m.hasLiveMinutesLink) {
        linkLines.push(`- ${m.title}: ${copy.liveLinkAvailableNote}`);
      }
    }
    if (linkLines.length > 0) {
      lines.push('');
      lines.push(copy.sectionMinutesLinks);
      lines.push(...linkLines);
    }
  }

  if (includeMarkersExplicit && pack.privateMarkers.length > 0) {
    lines.push('');
    lines.push(copy.sectionPrivateMarkers);
    for (const m of pack.privateMarkers) {
      lines.push(`- [${m.timeLabel}] [${m.categoryLabel}] ${m.note || '-'} (${m.meetingTitle})`);
    }
  } else {
    lines.push('');
    lines.push(copy.sharePrivateStrippedNote);
  }

  return `${lines.join('\n').trim()}\n`;
}

function asciiSlug(raw: string | null | undefined, maxLen = 40): string {
  const clean = sanitizeCompilationInline(raw);
  if (clean === '') return '';
  const folded = clean
    .replaceAll('đ', 'd')
    .replaceAll('Đ', 'D')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return folded.slice(0, maxLen).replace(/-+$/g, '');
}

/** Builds a safe ASCII filename using the scope slug and Vietnam ISO date. */
export function compilationExportFilename(pack: MeetingCompilationPack, ext: 'html' | 'md'): string {
  const scopeSlug = asciiSlug(pack.scopeTitle, 36) || asciiSlug(pack.scopeKind, 16) || 'pack';
  const datePart = /^\d{4}-\d{2}-\d{2}$/.test(pack.generatedIsoDay) ? pack.generatedIsoDay : 'undated';
  const safeExt = ext === 'md' ? 'md' : 'html';
  return `ho-so-cuoc-hop-${scopeSlug}-${datePart}.${safeExt}`;
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  if (anchor.style) {
    anchor.style.display = 'none';
  }
  if (document.body && typeof document.body.appendChild === 'function') {
    document.body.appendChild(anchor);
  }
  try {
    anchor.click();
  } finally {
    try {
      if (typeof anchor.remove === 'function') {
        anchor.remove();
      } else if (document.body && typeof document.body.removeChild === 'function') {
        document.body.removeChild(anchor);
      }
    } catch {
      // Ignore DOM detach errors.
    }
  }
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, BLOB_REVOKE_DELAY_MS);
}

/**
 * Opens the A4 printable compilation pack in a new Blob tab (`opener = null`, `location.replace`) and falls back
 * to downloading a standalone offline `.html` file when popups are blocked, revoking Blob URLs cleanly.
 * Returns `true` when the print tab opened, `false` when the download fallback ran.
 */
export function openCompilationPrintWindow(
  tabHtml: string,
  fallbackFilename: string,
  downloadHtml?: string | undefined,
): boolean {
  const tabBlob = new Blob([tabHtml], { type: 'text/html;charset=utf-8' });
  const tabUrl = URL.createObjectURL(tabBlob);
  let win: Window | null = null;
  try {
    win = window.open('', '_blank');
    if (win) {
      try {
        win.opener = null;
      } catch {
        // Ignore if opener is read-only in a restricted browser context.
      }
      win.location.replace(tabUrl);
      setTimeout(() => {
        URL.revokeObjectURL(tabUrl);
      }, BLOB_REVOKE_DELAY_MS);
      return true;
    }
  } catch {
    try {
      win?.close();
    } catch {
      // Ignore if tab is already closed.
    }
  }
  URL.revokeObjectURL(tabUrl);

  const fileHtml = downloadHtml ?? tabHtml;
  const dlBlob = new Blob([fileHtml], { type: 'text/html;charset=utf-8' });
  triggerBlobDownload(dlBlob, fallbackFilename);
  return false;
}

/** Downloads a UTF-8 Markdown compilation pack file with Blob URL revocation cleanup. */
export function downloadCompilationMarkdown(markdown: string, filename: string): void {
  const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
  triggerBlobDownload(blob, filename);
}

/** Copies text to the browser clipboard, returning true on success and false when unavailable or blocked. */
export async function copyCompilationText(text: string): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
    return false;
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
