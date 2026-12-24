// SPDX-License-Identifier: AGPL-3.0-only
// Professional A4 PDF meeting minutes print model, XSS-escaped CSP-safe HTML builder,
// and browser print-tab / HTML download fallback (#12392, ADR-0047).
// Pure deterministic formatting: works 100% with AI off or on, preserves full Vietnamese NFC diacritics,
// enforces draft/taint gating, displays participant display names only (zero raw emails, UUIDs,
// media URLs, or media tickets), and resolves Highlights/Clips Index from published transcript segments only.
import {
  textToSections,
  type Highlight,
  type MeetingLanguage,
  type MeetingResults,
  type MeetingSummaryTemplate,
  type MeetingVisibility,
  type MinutesTemplateCopy,
  type MinutesVersion,
} from '@ludy/kernel-contract';
import { formatHighlightTimestamp, linesOf, sortHighlightsChronologically } from './highlights.ts';
import { sameOriginStylesheetHrefs } from './intl-statements-print.ts';
import type { FormalMinutesDisplayMode } from './meeting-minutes-workbench.ts';
import { applyMinutesVersion, buildMinutes, dueText, parseVnMoment, type MinutesMeeting, type VnMoment } from './minutes.ts';
import { langTag } from './translation-targets.ts';

export { sameOriginStylesheetHrefs };

export type PrintLocale = 'vi' | 'en';

export interface MeetingMinutesPrintCopy {
  readonly exportPdf: string;
  readonly previewTitle: string;
  readonly previewDesc: string;
  readonly printAction: string;
  readonly fallbackAction: string;
  readonly close: string;
  readonly includeHighlights: string;
  readonly includeHighlightsEmpty: string;
  readonly highlightsDraftTranscriptNotice: string;
  readonly loadingHighlights: string;
  readonly highlightsLoadFailed: string;
  readonly retryHighlights: string;
  readonly fallbackOpenedNotice: string;
  readonly fallbackDownloadedNotice: string;
  readonly printHint: string;
  readonly standalonePrintHint: string;
  readonly aiOffNote: string;
  readonly draftGateNotice: string;
  readonly taintedDraftNotice: string;
  readonly unpublishedBodyNotice: string;
  readonly docTitle: string;
  readonly subjectPrefix: string;
  readonly draftWatermark: string;
  readonly publishedBadge: string;
  readonly draftBadge: string;
  readonly visibilityOrg: string;
  readonly visibilityAttendees: string;
  readonly metaDateTime: string;
  readonly metaDuration: string;
  readonly metaPlace: string;
  readonly metaVisibility: string;
  readonly metaParticipants: string;
  readonly recorderRole: string;
  readonly otherAttendeesNote: string;
  readonly unknownMember: string;
  readonly sectionSummary: string;
  readonly sectionTranslation: string;
  readonly sectionDecisions: string;
  readonly sectionActions: string;
  readonly sectionHighlights: string;
  readonly emptySummary: string;
  readonly emptyDecisions: string;
  readonly emptyActions: string;
  readonly colNo: string;
  readonly colTask: string;
  readonly colOwner: string;
  readonly colDue: string;
  readonly colTime: string;
  readonly colSpeaker: string;
  readonly colExcerpt: string;
  readonly colMarkedBy: string;
  readonly signSectionLabel: string;
  readonly signRecorder: string;
  readonly signChair: string;
  readonly signHint: string;
  readonly footerGenerated: string;
  readonly footerTimezone: string;
  readonly dots: string;
  readonly sheetHighlightsToggle: string;
}

export const MEETING_MINUTES_PRINT_COPY: Record<PrintLocale, MeetingMinutesPrintCopy> = {
  vi: {
    exportPdf: 'Xuất PDF',
    previewTitle: 'Xem trước bản in A4 (PDF)',
    previewDesc: 'Lưu thành tệp PDF khổ A4 với đầy đủ dấu tiếng Việt, quyết định, công việc và mục lục đoạn nổi bật.',
    printAction: 'In / Lưu PDF',
    fallbackAction: 'Mở tab in / Tải HTML',
    close: 'Đóng',
    includeHighlights: 'Kèm mục lục đoạn nổi bật',
    includeHighlightsEmpty: 'Chưa có đoạn nổi bật nào từ bản chép đã chia sẻ.',
    highlightsDraftTranscriptNotice: 'Đang có bản chép nháp chưa chia sẻ lại nên mục lục đoạn nổi bật tạm thời chưa khả dụng.',
    loadingHighlights: 'Đang tải đoạn nổi bật...',
    highlightsLoadFailed: 'Không thể tải danh sách đoạn nổi bật hoặc bản chép lúc này.',
    retryHighlights: 'Thử lại',
    fallbackOpenedNotice: 'Đã mở tab in A4. Hãy nhấn Ctrl+P (hoặc Cmd+P trên Mac) trong tab mới rồi chọn "Lưu dưới dạng PDF".',
    fallbackDownloadedNotice: 'Trình duyệt đã chặn cửa sổ bật lên nên tệp HTML in A4 đã được tải xuống. Mở tệp rồi nhấn Ctrl+P / Cmd+P để lưu PDF.',
    printHint: 'Chọn "Lưu dưới dạng PDF" (Save as PDF) và khổ giấy A4 trong hộp thoại in để xuất tệp PDF sắc nét.',
    standalonePrintHint: 'Nhấn Ctrl+P (hoặc Cmd+P trên Mac), sau đó chọn "Lưu dưới dạng PDF" và khổ giấy A4 trong hộp thoại in.',
    aiOffNote: 'Tạo tự động từ dữ liệu cuộc họp đã lưu, hoạt động đầy đủ ngay cả khi tắt AI.',
    draftGateNotice: 'Bản nháp chưa chia sẻ. Chỉ người ghi biên bản mới xem được nội dung nháp đã rà soát.',
    taintedDraftNotice: 'Bản nháp do AI gợi ý chưa được rà soát nên nội dung được giữ lại. Hãy kiểm tra và chia sẻ biên bản trước khi xuất.',
    unpublishedBodyNotice: 'Biên bản này chưa được chia sẻ. Chỉ hiển thị thông tin hành chính và khung chữ ký.',
    docTitle: 'BIÊN BẢN CUỘC HỌP',
    subjectPrefix: 'V/v',
    draftWatermark: 'BẢN NHÁP',
    publishedBadge: 'Đã chia sẻ',
    draftBadge: 'Bản nháp',
    visibilityOrg: 'Toàn công ty',
    visibilityAttendees: 'Người tham dự',
    metaDateTime: 'Thời gian',
    metaDuration: 'Thời lượng',
    metaPlace: 'Địa điểm',
    metaVisibility: 'Phạm vi',
    metaParticipants: 'Thành phần tham dự',
    recorderRole: 'Người ghi biên bản',
    otherAttendeesNote: 'Và các thành viên khác tham dự',
    unknownMember: 'Thành viên',
    sectionSummary: 'I. NỘI DUNG CUỘC HỌP',
    sectionTranslation: 'Bản dịch kèm theo',
    sectionDecisions: 'II. CÁC QUYẾT ĐỊNH CHÍNH',
    sectionActions: 'III. CÔNG VIỆC CẦN THỰC HIỆN',
    sectionHighlights: 'IV. MỤC LỤC ĐOẠN NỔI BẬT',
    emptySummary: 'Không có nội dung tóm tắt.',
    emptyDecisions: 'Không có quyết định nào được ghi nhận.',
    emptyActions: 'Không có công việc nào được giao.',
    colNo: 'STT',
    colTask: 'Nội dung công việc',
    colOwner: 'Người phụ trách',
    colDue: 'Hạn hoàn thành',
    colTime: 'Thời điểm',
    colSpeaker: 'Người nói',
    colExcerpt: 'Trích đoạn',
    colMarkedBy: 'Đánh dấu bởi',
    signSectionLabel: 'Chữ ký xác nhận',
    signRecorder: 'NGƯỜI GHI BIÊN BẢN',
    signChair: 'CHỦ TRÌ CUỘC HỌP',
    signHint: '(Ký, ghi rõ họ tên)',
    footerGenerated: 'Biên bản cuộc họp Ludy',
    footerTimezone: 'Múi giờ: Việt Nam (UTC+7)',
    dots: '........................',
    sheetHighlightsToggle: 'Kèm mục lục đoạn nổi bật',
  },
  en: {
    exportPdf: 'Export PDF',
    previewTitle: 'A4 PDF Print Preview',
    previewDesc: 'Save as a formatted A4 PDF with Vietnamese and English typography, decisions, action items, and highlights index.',
    printAction: 'Print / Save PDF',
    fallbackAction: 'Open print tab / Download HTML',
    close: 'Close',
    includeHighlights: 'Include highlights & clips index',
    includeHighlightsEmpty: 'No highlights available from published transcript segments.',
    highlightsDraftTranscriptNotice: 'A new draft transcript is in progress, so the published highlights index is temporarily unavailable.',
    loadingHighlights: 'Loading highlights...',
    highlightsLoadFailed: 'Could not load highlights or transcript right now.',
    retryHighlights: 'Retry',
    fallbackOpenedNotice: 'Opened A4 print tab. Press Ctrl+P (or Cmd+P on Mac) in the new tab, then choose "Save as PDF".',
    fallbackDownloadedNotice: 'Popup was blocked; downloaded the standalone A4 printable HTML file instead. Open it and press Ctrl+P / Cmd+P to save as PDF.',
    printHint: 'Choose "Save as PDF" and paper size A4 in your print dialog for crisp typography.',
    standalonePrintHint: 'Press Ctrl+P (or Cmd+P on Mac), then choose "Save as PDF" and paper size A4 in your browser print dialog.',
    aiOffNote: 'Generated deterministically from saved meeting records; works identically with AI off.',
    draftGateNotice: 'Unpublished draft. Only the recorder can preview reviewed draft content.',
    taintedDraftNotice: 'Unreviewed AI-assisted draft content is withheld from export. Review and publish minutes before exporting.',
    unpublishedBodyNotice: 'Minutes have not been published yet. Only meeting metadata and the signature block are shown.',
    docTitle: 'MEETING MINUTES',
    subjectPrefix: 'Re',
    draftWatermark: 'DRAFT',
    publishedBadge: 'Published',
    draftBadge: 'Draft',
    visibilityOrg: 'Organization',
    visibilityAttendees: 'Attendees only',
    metaDateTime: 'Date & time',
    metaDuration: 'Duration',
    metaPlace: 'Location',
    metaVisibility: 'Visibility',
    metaParticipants: 'Participants',
    recorderRole: 'Recorder',
    otherAttendeesNote: 'And other organization attendees',
    unknownMember: 'Member',
    sectionSummary: 'I. MEETING SUMMARY',
    sectionTranslation: 'Translated version',
    sectionDecisions: 'II. KEY DECISIONS',
    sectionActions: 'III. ACTION ITEMS',
    sectionHighlights: 'IV. HIGHLIGHTS & CLIPS INDEX',
    emptySummary: 'No summary content.',
    emptyDecisions: 'No key decisions recorded.',
    emptyActions: 'No action items recorded.',
    colNo: 'No.',
    colTask: 'Task',
    colOwner: 'Assignee',
    colDue: 'Due date',
    colTime: 'Timestamp',
    colSpeaker: 'Speaker',
    colExcerpt: 'Excerpt',
    colMarkedBy: 'Marked by',
    signSectionLabel: 'Signatures',
    signRecorder: 'MINUTE TAKER',
    signChair: 'MEETING CHAIR',
    signHint: '(Signature, full name)',
    footerGenerated: 'Ludy Meeting Minutes',
    footerTimezone: 'Timezone: Asia/Ho_Chi_Minh (UTC+7)',
    dots: '........................',
    sheetHighlightsToggle: 'Include highlights index',
  },
};

export interface MeetingMinutesPrintMember {
  readonly userId: string;
  readonly displayName: string | null;
  readonly email?: string | null | undefined;
}

export interface PrintTranscriptSegmentLike {
  readonly id?: string | undefined;
  readonly startSeconds: number;
  readonly endSeconds?: number | null | undefined;
  readonly speakerLabel?: string | null | undefined;
  readonly text?: string | null | undefined;
  readonly stage?: 'draft' | 'published' | undefined;
}

export interface MeetingMinutesPrintMeetingInput {
  readonly id: string;
  readonly title: string;
  readonly startedAt: string | null;
  readonly createdAt: string;
  readonly endedAt: string | null;
  readonly lengthSeconds?: number | null | undefined;
  readonly place?: string | null | undefined;
  readonly visibility: MeetingVisibility;
  readonly recorderUserId: string;
  readonly readers: readonly string[];
  readonly summaryTemplate: MeetingSummaryTemplate;
  readonly minutesTemplate: MinutesTemplateCopy | null;
  readonly isRecorder: boolean;
  readonly language?: MeetingLanguage | undefined;
}

export interface BuildMeetingMinutesPrintInput {
  readonly meeting: MeetingMinutesPrintMeetingInput;
  readonly results: MeetingResults;
  readonly orgName: string;
  readonly members: readonly MeetingMinutesPrintMember[];
  readonly locale: PrintLocale;
  readonly placeOverride?: string | null | undefined;
  readonly translatedVersion?: MinutesVersion | null | undefined;
  readonly displayMode?: FormalMinutesDisplayMode | undefined;
  readonly sectionTitleOf?: ((key: string) => string) | undefined;
  readonly highlights?: readonly Highlight[] | undefined;
  readonly transcriptSegments?: readonly PrintTranscriptSegmentLike[] | undefined;
  readonly includeHighlights?: boolean | undefined;
  readonly viewerUserId?: string | null | undefined;
  readonly viewerDisplayName?: string | null | undefined;
}

export interface MeetingMinutesPrintParticipant {
  readonly name: string;
  readonly isRecorder: boolean;
}

export interface MeetingMinutesPrintSection {
  readonly key: string | null;
  readonly title: string | null;
  readonly text: string;
}

export interface MeetingMinutesPrintDecision {
  readonly text: string;
  readonly translatedText?: string | undefined;
}

export interface MeetingMinutesPrintAction {
  readonly title: string;
  readonly translatedTitle?: string | undefined;
  readonly owner: string | null;
  readonly due: string | null;
}

export interface MeetingMinutesHighlightItem {
  readonly id: string;
  readonly timestampRange: string;
  readonly speaker: string;
  readonly excerpt: string;
  readonly markedBy: string;
}

export type DraftBlockedReason = 'unpublished' | 'tainted_or_unread' | null;

export interface MeetingMinutesPrintModel {
  readonly locale: PrintLocale;
  readonly sheetLang: string;
  readonly translatedLang?: string | undefined;
  readonly displayMode: FormalMinutesDisplayMode;
  readonly orgName: string;
  readonly documentTitle: string;
  readonly meetingTitle: string;
  readonly dateTimeLabel: string;
  readonly durationLabel: string | null;
  readonly place: string | null;
  readonly visibility: MeetingVisibility;
  readonly visibilityLabel: string;
  readonly isPublished: boolean;
  readonly showDraftWatermark: boolean;
  readonly draftBlockedReason: DraftBlockedReason;
  readonly canRenderBody: boolean;
  readonly participants: readonly MeetingMinutesPrintParticipant[];
  readonly otherAttendees: boolean;
  readonly sections: readonly MeetingMinutesPrintSection[];
  readonly translatedSections: readonly MeetingMinutesPrintSection[];
  readonly decisions: readonly MeetingMinutesPrintDecision[];
  readonly actions: readonly MeetingMinutesPrintAction[];
  readonly highlightsIndex: readonly MeetingMinutesHighlightItem[];
}

export interface BuildMeetingMinutesPrintHtmlOptions {
  readonly stylesheetHrefs?: readonly string[] | undefined;
  readonly origin?: string | null | undefined;
  /** True only for downloaded offline .html fallback files; false keeps strict style-src 'self' for blob: tabs. */
  readonly includeInlineFallbackStyle?: boolean | undefined;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_TOKEN_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const FORMAT_CHARS_RE = /\p{Cf}/gu;
const LINE_BREAK_RE = /\r\n?|\u0085|\u2028|\u2029/g;
const WHITESPACE_RE = /\s+/gu;
const HIGHLIGHT_EXCERPT_MAX = 360;
const BLOB_REVOKE_DELAY_MS = 60_000;

export function escapeHtml(value: string | null | undefined): string {
  return (value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function isWhitespaceControl(code: number): boolean {
  return (
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0b ||
    code === 0x0c ||
    code === 0x0d ||
    code === 0x85 ||
    code === 0x2028 ||
    code === 0x2029
  );
}

function isStrippedBmpChar(code: number): boolean {
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x034f ||
    code === 0x115f ||
    code === 0x1160 ||
    (code >= 0x180b && code <= 0x180e) ||
    code === 0x2800 ||
    code === 0x3164 ||
    code === 0xffa0
  );
}

function stripControlsAndSurrogates(text: string, preserveNewline: boolean): string {
  if (text.length === 0) return '';
  let out = '';
  let chunkStart = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : -1;
      if (next >= 0xdc00 && next <= 0xdfff) {
        // Strip Unicode Tag characters (U+E0000..U+E007F).
        if (code === 0xdb40 && next >= 0xdc00 && next <= 0xdc7f) {
          out += text.slice(chunkStart, i);
          chunkStart = i + 2;
        }
        i += 1;
        continue;
      }
      out += text.slice(chunkStart, i);
      chunkStart = i + 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      out += text.slice(chunkStart, i);
      chunkStart = i + 1;
      continue;
    }
    if (preserveNewline && code === 0x0a) {
      continue;
    }
    if (isWhitespaceControl(code)) {
      out += `${text.slice(chunkStart, i)} `;
      chunkStart = i + 1;
      continue;
    }
    if (isStrippedBmpChar(code)) {
      out += text.slice(chunkStart, i);
      chunkStart = i + 1;
    }
  }
  if (chunkStart === 0) return text;
  return out + text.slice(chunkStart);
}

/** Strips C0/C1 controls, BiDi/invisible format chars, and lone surrogates; normalizes Vietnamese text to NFC. */
export function sanitizePrintInline(value: string | null | undefined): string {
  if (typeof value !== 'string' || value.length === 0) return '';
  return stripControlsAndSurrogates(value, false)
    .replace(FORMAT_CHARS_RE, '')
    .normalize('NFC')
    .replace(WHITESPACE_RE, ' ')
    .trim();
}

/** Multiline variant preserving paragraph line breaks while stripping controls, BiDi marks, and lone surrogates. */
export function sanitizePrintMultiline(value: string | null | undefined): string {
  if (typeof value !== 'string' || value.length === 0) return '';
  const normalizedLines = value.replace(LINE_BREAK_RE, '\n');
  const cleaned = stripControlsAndSurrogates(normalizedLines, true)
    .replace(FORMAT_CHARS_RE, '')
    .normalize('NFC');
  const lines = cleaned.split('\n').map((line) => line.replace(/[ \t]+$/gu, ''));
  let start = 0;
  while (start < lines.length && lines[start]!.trim() === '') start += 1;
  let end = lines.length - 1;
  while (end >= start && lines[end]!.trim() === '') end -= 1;
  if (start > end) return '';
  return lines.slice(start, end + 1).join('\n').trim();
}

function isRawUuid(value: string): boolean {
  return UUID_RE.test(value.trim());
}

function isEmailAddress(value: string): boolean {
  const trimmed = value.trim();
  return EMAIL_TOKEN_RE.test(trimmed) || (trimmed.includes('@') && /\S+@\S+\.\S+/.test(trimmed));
}

/** Returns a safe display name only; rejects raw UUIDs and email addresses so emails never leak into PDFs. */
export function safeDisplayName(value: string | null | undefined): string | null {
  const clean = sanitizePrintInline(value);
  if (clean === '' || isRawUuid(clean) || isEmailAddress(clean)) return null;
  return clean;
}

function displayNameOfMember(
  members: readonly MeetingMinutesPrintMember[],
  userId: string,
  fallback: string,
): string {
  const normalizedId = sanitizePrintInline(userId).toLowerCase();
  if (normalizedId === '') return fallback;
  const found = members.find((m) => sanitizePrintInline(m.userId).toLowerCase() === normalizedId);
  if (!found) return fallback;
  // Strictly displayName only: never fall back to found.email or userId.
  return safeDisplayName(found.displayName) ?? fallback;
}

function cutCodePoints(value: string, max: number): string {
  const chars = Array.from(value);
  if (chars.length <= max) return value;
  if (max <= 3) return chars.slice(0, Math.max(0, max)).join('');
  return `${chars.slice(0, max - 3).join('').trimEnd()}...`;
}

function formatDateTimeRange(from: VnMoment, to: VnMoment | null, locale: PrintLocale): string {
  if (locale === 'en') {
    return to
      ? `${from.time} - ${to.time}, ${from.day}/${from.month}/${from.year}`
      : `From ${from.time}, ${from.day}/${from.month}/${from.year}`;
  }
  return to
    ? `Từ ${from.time} đến ${to.time}, ngày ${from.day} tháng ${from.month} năm ${from.year}`
    : `Từ ${from.time}, ngày ${from.day} tháng ${from.month} năm ${from.year}`;
}

function computeDurationSeconds(meeting: Pick<MeetingMinutesPrintMeetingInput, 'lengthSeconds' | 'startedAt' | 'endedAt'>): number | null {
  if (typeof meeting.lengthSeconds === 'number' && Number.isFinite(meeting.lengthSeconds) && meeting.lengthSeconds > 0) {
    return Math.round(meeting.lengthSeconds);
  }
  if (typeof meeting.startedAt === 'string' && typeof meeting.endedAt === 'string') {
    const startMs = Date.parse(meeting.startedAt);
    const endMs = Date.parse(meeting.endedAt);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
      return Math.round((endMs - startMs) / 1000);
    }
  }
  return null;
}

export function formatDurationLabel(seconds: number | null, locale: PrintLocale): string | null {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return null;
  const totalMinutes = Math.floor(seconds / 60);
  if (totalMinutes < 1) {
    return locale === 'en' ? '< 1 min' : '< 1 phút';
  }
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  if (locale === 'en') {
    if (hours > 0 && mins > 0) return `${hours}h ${mins}m`;
    if (hours > 0) return `${hours}h`;
    return `${mins} min`;
  }
  if (hours > 0 && mins > 0) return `${hours} giờ ${mins} phút`;
  if (hours > 0) return `${hours} giờ`;
  return `${mins} phút`;
}

function finiteNonNegative(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return value === 0 ? 0 : value;
}

/** Returns true when segments exist but all are unpublished drafts (so published highlights cannot be resolved). */
export function hasOnlyDraftTranscriptSegments(
  transcriptSegments: readonly PrintTranscriptSegmentLike[] | null | undefined,
): boolean {
  if (!Array.isArray(transcriptSegments) || transcriptSegments.length === 0) return false;
  let sawValid = false;
  for (const seg of transcriptSegments) {
    if (!seg || typeof seg !== 'object' || finiteNonNegative(seg.startSeconds) === null) continue;
    sawValid = true;
    if (seg.stage === 'published') return false;
  }
  return sawValid;
}

/**
 * Resolves the optional Highlights / Clips Index from loaded highlights and PUBLISHED transcript segments only.
 * Unpublished draft transcript lines are never included; redacted transcript text stays redacted.
 * Exporter's own marks (`mine: true` with `markedBy: null`) resolve to the exporter's display name (or generic
 * fallback), never a relative "You" / "Bạn" label that would misattribute rows to other recipients.
 */
export function buildMeetingMinutesHighlightsIndex(
  highlights: readonly Highlight[] | null | undefined,
  transcriptSegments: readonly PrintTranscriptSegmentLike[] | null | undefined,
  locale: PrintLocale,
  viewerDisplayName?: string | null | undefined,
): MeetingMinutesHighlightItem[] {
  if (!Array.isArray(highlights) || highlights.length === 0) return [];
  if (!Array.isArray(transcriptSegments) || transcriptSegments.length === 0) return [];

  const copy = MEETING_MINUTES_PRINT_COPY[locale];
  const resolvedViewerName = safeDisplayName(viewerDisplayName);
  // Strictly published transcript segments only (ADR-0047: draft transcript lines never leak into minutes export).
  const publishedSegments = transcriptSegments.filter(
    (seg): seg is PrintTranscriptSegmentLike =>
      Boolean(seg) &&
      typeof seg === 'object' &&
      seg.stage === 'published' &&
      finiteNonNegative(seg.startSeconds) !== null,
  );
  if (publishedSegments.length === 0) return [];

  const ordered = sortHighlightsChronologically(highlights);
  const out: MeetingMinutesHighlightItem[] = [];
  for (const h of ordered) {
    if (!h || typeof h !== 'object') continue;
    const hStart = finiteNonNegative(h.startSeconds);
    const hEnd = finiteNonNegative(h.endSeconds);
    if (hStart === null || hEnd === null || hEnd < hStart) continue;

    const covered = linesOf({ startSeconds: hStart, endSeconds: hEnd }, publishedSegments);
    if (covered.length === 0) continue;

    const firstCovered = covered[0]!;
    let maxEnd = Math.max(hEnd, firstCovered.startSeconds);
    const speakers: string[] = [];
    const seenSpeakers = new Set<string>();
    const excerptParts: string[] = [];

    for (const seg of covered) {
      const segEnd = finiteNonNegative(seg.endSeconds);
      if (segEnd !== null && segEnd > maxEnd) maxEnd = segEnd;
      if (seg.startSeconds > maxEnd) maxEnd = seg.startSeconds;
      const speaker = safeDisplayName(seg.speakerLabel);
      if (speaker !== null) {
        const key = speaker.toLowerCase();
        if (!seenSpeakers.has(key)) {
          seenSpeakers.add(key);
          speakers.push(speaker);
        }
      }
      const lineText = sanitizePrintInline(seg.text);
      if (lineText !== '') excerptParts.push(lineText);
    }

    const excerptRaw = excerptParts.join(' ');
    if (excerptRaw === '') continue;

    const startLabel = formatHighlightTimestamp(firstCovered.startSeconds);
    const endLabel = formatHighlightTimestamp(maxEnd);
    const markedBy = h.mine
      ? (safeDisplayName(h.markedBy) ?? resolvedViewerName ?? copy.unknownMember)
      : (safeDisplayName(h.markedBy) ?? copy.unknownMember);

    out.push({
      id: sanitizePrintInline(h.id) || `hl-${out.length + 1}`,
      timestampRange: `[${startLabel} - ${endLabel}]`,
      speaker: speakers.length > 0 ? speakers.join(', ') : '-',
      excerpt: cutCodePoints(excerptRaw, HIGHLIGHT_EXCERPT_MAX),
      markedBy,
    });
  }
  return out;
}

function buildDraftSections(
  meeting: MeetingMinutesPrintMeetingInput,
  summary: string,
  sectionTitleOf?: ((key: string) => string) | undefined,
): MeetingMinutesPrintSection[] {
  const cleanedSummary = sanitizePrintMultiline(summary);
  if (cleanedSummary === '' || cleanedSummary === '-') return [];
  const copy = meeting.summaryTemplate === 'custom' ? meeting.minutesTemplate : null;
  const titleByKey = new Map<string, string>();
  if (copy) {
    for (const section of copy.sections) {
      const cleanTitle = sanitizePrintInline(section.title);
      if (cleanTitle !== '') titleByKey.set(section.key, cleanTitle);
    }
  }
  const matchCopySections = copy
    ? copy.sections
        .map((s) => ({ ...s, title: sanitizePrintInline(s.title) }))
        .filter((s) => s.title !== '')
    : null;
  const parsed = textToSections(meeting.summaryTemplate, cleanedSummary, matchCopySections);
  if (parsed && parsed.length > 0) {
    const sections: MeetingMinutesPrintSection[] = [];
    for (const s of parsed) {
      const text = sanitizePrintMultiline(s.text);
      if (text === '') continue;
      const customTitle = titleByKey.get(s.key) ?? null;
      const fallbackTitle = customTitle ?? (sectionTitleOf ? sanitizePrintInline(sectionTitleOf(s.key)) || null : null);
      sections.push({ key: s.key, title: fallbackTitle, text });
    }
    if (sections.length > 0) return sections;
  }
  return [{ key: null, title: null, text: cleanedSummary }];
}

function resolveSectionTitles(
  sections: readonly { key: string | null; title: string | null; text: string }[],
  sectionTitleOf?: ((key: string) => string) | undefined,
): MeetingMinutesPrintSection[] {
  const out: MeetingMinutesPrintSection[] = [];
  for (const s of sections) {
    const text = sanitizePrintMultiline(s.text);
    if (text === '') continue;
    const explicit = sanitizePrintInline(s.title);
    const resolved = explicit !== '' ? explicit : s.key !== null && sectionTitleOf ? sanitizePrintInline(sectionTitleOf(s.key)) : '';
    out.push({
      key: s.key,
      title: resolved !== '' ? resolved : null,
      text,
    });
  }
  return out;
}

/**
 * Builds the sanitized, privacy-compliant print model for A4 PDF export.
 * - Published meetings render ONLY published content (never newer unpublished drafts).
 * - Unpublished meetings gate draft content: non-recorders never see drafts; recorders with tainted AI
 *   drafts or unread transcript lines have draft body content withheld until reviewed.
 * - Participants and action assignees resolve display names only (never raw emails or UUIDs).
 */
export function buildMeetingMinutesPrintModel(input: BuildMeetingMinutesPrintInput): MeetingMinutesPrintModel {
  const { meeting, results, members, locale, sectionTitleOf } = input;
  const copy = MEETING_MINUTES_PRINT_COPY[locale];

  const safeNameOf = (userId: string): string => displayNameOfMember(members, userId, copy.unknownMember);
  const minutesMeeting: MinutesMeeting = {
    startedAt: meeting.startedAt,
    createdAt: meeting.createdAt,
    endedAt: meeting.endedAt,
    recorderUserId: meeting.recorderUserId,
    readers: meeting.readers,
    visibility: meeting.visibility,
    summaryTemplate: meeting.summaryTemplate,
    minutesTemplate: meeting.minutesTemplate,
  };
  const baseModel = buildMinutes(minutesMeeting, results, safeNameOf);

  const isPublished = baseModel.published;
  const isRecorder = Boolean(meeting.isRecorder && results.isRecorder);
  const hasUnreadOrInvalidTranscript =
    results.transcriptUnread !== undefined &&
    (!Number.isFinite(results.transcriptUnread) || results.transcriptUnread !== 0);
  const draftItems = results.items.filter((item) => item.stage === 'draft');
  const hasTaintedDraft =
    Boolean(results.draft?.tainted) ||
    draftItems.some((item) => item.tainted) ||
    hasUnreadOrInvalidTranscript;

  const effectiveMode: FormalMinutesDisplayMode =
    isPublished && input.translatedVersion ? (input.displayMode ?? 'original') : 'original';
  const translatedModel =
    isPublished && input.translatedVersion ? applyMinutesVersion(baseModel, input.translatedVersion) : null;
  const translatedLangTag = input.translatedVersion ? langTag(input.translatedVersion.language) || undefined : undefined;
  const activePublishedModel =
    effectiveMode === 'translated' && translatedModel ? translatedModel : baseModel;

  const sheetLang =
    effectiveMode === 'translated' && translatedLangTag
      ? translatedLangTag
      : locale;

  let draftBlockedReason: DraftBlockedReason = null;
  let canRenderBody = false;
  let sections: MeetingMinutesPrintSection[] = [];
  let translatedSections: MeetingMinutesPrintSection[] = [];
  let decisions: MeetingMinutesPrintDecision[] = [];
  let actions: MeetingMinutesPrintAction[] = [];

  if (isPublished) {
    canRenderBody = true;
    sections = resolveSectionTitles(activePublishedModel.sections, sectionTitleOf);
    if (effectiveMode === 'bilingual' && translatedModel && translatedModel.sections !== baseModel.sections) {
      translatedSections = resolveSectionTitles(translatedModel.sections, sectionTitleOf);
    }
    decisions = activePublishedModel.conclusions
      .map((text, idx) => {
        const clean = sanitizePrintInline(text);
        if (clean === '') return null;
        const translatedText =
          effectiveMode === 'bilingual' && translatedModel
            ? sanitizePrintInline(translatedModel.conclusions[idx])
            : '';
        return {
          text: clean,
          ...(translatedText !== '' && translatedText !== clean ? { translatedText } : {}),
        };
      })
      .filter((entry): entry is MeetingMinutesPrintDecision => entry !== null);

    actions = activePublishedModel.actions
      .map((action, idx) => {
        const title = sanitizePrintInline(action.title);
        if (title === '') return null;
        const translatedTitle =
          effectiveMode === 'bilingual' && translatedModel
            ? sanitizePrintInline(translatedModel.actions[idx]?.title)
            : '';
        const owner = safeDisplayName(action.owner);
        const due = sanitizePrintInline(action.due) || null;
        return {
          title,
          ...(translatedTitle !== '' && translatedTitle !== title ? { translatedTitle } : {}),
          owner,
          due,
        };
      })
      .filter((entry): entry is MeetingMinutesPrintAction => entry !== null);
  } else if (!isRecorder) {
    // Non-recorders NEVER see unpublished drafts.
    draftBlockedReason = 'unpublished';
    canRenderBody = false;
  } else if (hasTaintedDraft) {
    // Unreviewed AI-tainted or unread-transcript drafts are gated from export.
    draftBlockedReason = 'tainted_or_unread';
    canRenderBody = false;
  } else if (results.draft !== null || draftItems.length > 0) {
    // Recorder's own reviewed / manual (AI-off) unpublished draft, shown with prominent DRAFT watermark.
    canRenderBody = true;
    sections = results.draft ? buildDraftSections(meeting, results.draft.summary, sectionTitleOf) : [];
    decisions = (results.draft?.decisions ?? [])
      .map((d) => sanitizePrintInline(d))
      .filter((d) => d !== '')
      .map((text) => ({ text }));
    actions = draftItems
      .map((item) => {
        const title = sanitizePrintInline(item.title);
        if (title === '') return null;
        const whoId = sanitizePrintInline(item.whoUserId);
        // Only matched org member displayName; never raw email, UUID, or unverified AI guess.
        const owner = whoId !== '' ? safeDisplayName(displayNameOfMember(members, whoId, '')) : null;
        const due = dueText(item.whenDate);
        return { title, owner, due };
      })
      .filter((entry): entry is MeetingMinutesPrintAction => entry !== null);
  } else {
    draftBlockedReason = 'unpublished';
    canRenderBody = false;
  }

  const participants: MeetingMinutesPrintParticipant[] = baseModel.attendees.map((rawName, idx) => ({
    name: safeDisplayName(rawName) ?? copy.unknownMember,
    isRecorder: idx === 0,
  }));

  const rawPlace = input.placeOverride !== undefined ? input.placeOverride : meeting.place;
  const cleanPlace = sanitizePrintInline(rawPlace);
  const cleanOrgName = sanitizePrintInline(input.orgName) || (locale === 'en' ? 'Organization' : 'Tổ chức');
  const cleanMeetingTitle = sanitizePrintInline(meeting.title) || copy.docTitle;
  const durationLabel = formatDurationLabel(computeDurationSeconds(meeting), locale);
  const visibilityLabel = meeting.visibility === 'org' ? copy.visibilityOrg : copy.visibilityAttendees;

  const resolvedViewerName =
    (typeof input.viewerUserId === 'string' && input.viewerUserId.trim() !== ''
      ? safeDisplayName(displayNameOfMember(members, input.viewerUserId, ''))
      : null) ??
    safeDisplayName(input.viewerDisplayName) ??
    (isRecorder ? safeDisplayName(displayNameOfMember(members, meeting.recorderUserId, '')) : null);

  const includeHighlights = isPublished && input.includeHighlights !== false;
  const highlightsIndex = includeHighlights
    ? buildMeetingMinutesHighlightsIndex(input.highlights, input.transcriptSegments, locale, resolvedViewerName)
    : [];

  return {
    locale,
    sheetLang,
    ...(translatedLangTag ? { translatedLang: translatedLangTag } : {}),
    displayMode: effectiveMode,
    orgName: cleanOrgName,
    documentTitle: copy.docTitle,
    meetingTitle: cleanMeetingTitle,
    dateTimeLabel: formatDateTimeRange(baseModel.from, baseModel.to, locale),
    durationLabel,
    place: cleanPlace !== '' ? cleanPlace : null,
    visibility: meeting.visibility,
    visibilityLabel,
    isPublished,
    showDraftWatermark: !isPublished,
    draftBlockedReason,
    canRenderBody,
    participants,
    otherAttendees: Boolean(baseModel.otherAttendees),
    sections,
    translatedSections,
    decisions,
    actions,
    highlightsIndex,
  };
}

const STANDALONE_FALLBACK_CSS = `
@page { size: A4; margin: 16mm 14mm 18mm 14mm; }
* { box-sizing: border-box; }
body {
  font-family: 'Be Vietnam Pro', ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
  color: CanvasText;
  background: Canvas;
  margin: 0;
  padding: 20px;
  font-size: 13px;
  line-height: 1.55;
  color-scheme: light;
}
.mm-pdf-hint {
  max-width: 210mm;
  margin: 0 auto 14px;
  border: 1px dashed color-mix(in srgb, currentColor 32%, transparent);
  background: color-mix(in srgb, currentColor 3%, Canvas);
  color: color-mix(in srgb, CanvasText 82%, Canvas);
  padding: 8px 12px;
  border-radius: 6px;
  font-size: 12px;
}
.mm-pdf-sheet {
  position: relative;
  max-width: 210mm;
  margin: 0 auto;
  background: Canvas;
  color: CanvasText;
  border: 1px solid color-mix(in srgb, currentColor 18%, transparent);
  border-radius: 6px;
  padding: 24px 28px;
}
.mm-pdf-letterhead {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  border-bottom: 2px solid currentColor;
  padding-bottom: 10px;
  margin-bottom: 14px;
}
.mm-pdf-org { font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; color: CanvasText; margin: 0; }
.mm-pdf-badges { display: flex; flex-wrap: wrap; gap: 6px; justify-content: flex-end; }
.mm-pdf-badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; border: 1px solid color-mix(in srgb, currentColor 28%, transparent); color: color-mix(in srgb, CanvasText 84%, Canvas); background: color-mix(in srgb, currentColor 4%, Canvas); }
.mm-pdf-badge-draft { border-color: currentColor; color: CanvasText; background: color-mix(in srgb, currentColor 8%, Canvas); }
.mm-pdf-title-block { text-align: center; margin-bottom: 16px; }
.mm-pdf-doc-title { margin: 0; font-size: 20px; font-weight: 700; letter-spacing: 0.04em; color: CanvasText; }
.mm-pdf-subject { margin: 4px 0 0; font-size: 14px; font-weight: 600; color: color-mix(in srgb, CanvasText 90%, Canvas); overflow-wrap: anywhere; }
.mm-pdf-watermark-stamp {
  display: inline-block;
  margin-top: 8px;
  padding: 3px 14px;
  border: 2px solid currentColor;
  border-radius: 4px;
  color: CanvasText;
  font-size: 13px;
  font-weight: 700;
  letter-spacing: 0.14em;
  text-transform: uppercase;
}
.mm-pdf-meta {
  display: grid;
  grid-template-columns: 150px 1fr;
  gap: 4px 12px;
  margin: 0 0 16px;
  padding: 10px 12px;
  background: color-mix(in srgb, currentColor 3%, Canvas);
  border: 1px solid color-mix(in srgb, currentColor 18%, transparent);
  border-radius: 6px;
}
.mm-pdf-meta dt { font-weight: 600; color: color-mix(in srgb, CanvasText 70%, Canvas); margin: 0; }
.mm-pdf-meta dd { margin: 0; color: CanvasText; overflow-wrap: anywhere; }
.mm-pdf-participants { margin: 0; padding-left: 18px; }
.mm-pdf-notice { border: 1px dashed color-mix(in srgb, currentColor 35%, transparent); border-radius: 6px; padding: 10px 12px; background: color-mix(in srgb, currentColor 3%, Canvas); color: color-mix(in srgb, CanvasText 84%, Canvas); margin-bottom: 16px; }
.mm-pdf-section { margin-bottom: 16px; }
.mm-pdf-section-title { font-size: 13px; font-weight: 700; color: CanvasText; border-bottom: 1px solid color-mix(in srgb, currentColor 28%, transparent); padding-bottom: 4px; margin: 0 0 8px; break-after: avoid; page-break-after: avoid; }
.mm-pdf-subsection { margin-bottom: 8px; }
.mm-pdf-subsection-title { font-size: 13px; font-weight: 600; margin: 0 0 4px; color: color-mix(in srgb, CanvasText 90%, Canvas); }
.mm-pdf-paragraph { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.mm-pdf-translation-box { margin-top: 10px; padding-top: 8px; border-top: 1px dashed color-mix(in srgb, currentColor 28%, transparent); color: color-mix(in srgb, CanvasText 82%, Canvas); }
.mm-pdf-decisions { margin: 0; padding-left: 20px; }
.mm-pdf-decision-item { margin-bottom: 5px; break-inside: avoid; page-break-inside: avoid; overflow-wrap: anywhere; }
.mm-pdf-translation-line { display: block; color: color-mix(in srgb, CanvasText 70%, Canvas); font-size: 12px; margin-top: 2px; }
.mm-pdf-table { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: 12px; }
.mm-pdf-table thead { display: table-header-group; }
.mm-pdf-table th, .mm-pdf-table td { border: 1px solid color-mix(in srgb, currentColor 24%, transparent); padding: 6px 8px; text-align: left; vertical-align: top; overflow-wrap: anywhere; }
.mm-pdf-table thead th { background: color-mix(in srgb, currentColor 6%, Canvas); font-weight: 700; color: CanvasText; }
.mm-pdf-table tr { break-inside: avoid; page-break-inside: avoid; }
.mm-pdf-col-no { width: 42px; text-align: center; font-variant-numeric: tabular-nums; }
.mm-pdf-col-owner { width: 22%; }
.mm-pdf-col-due { width: 18%; font-variant-numeric: tabular-nums; }
.mm-pdf-col-time { width: 18%; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; font-variant-numeric: tabular-nums; }
.mm-pdf-col-speaker { width: 18%; font-weight: 600; }
.mm-pdf-col-marked { width: 18%; }
.mm-pdf-signatures { display: grid; grid-template-columns: repeat(2, 1fr); gap: 28px; margin-top: 24px; text-align: center; break-inside: avoid; page-break-inside: avoid; }
.mm-pdf-sign-role { font-weight: 700; font-size: 12px; margin: 0; }
.mm-pdf-sign-hint { font-style: italic; font-size: 11px; color: color-mix(in srgb, CanvasText 65%, Canvas); margin: 2px 0 0; }
.mm-pdf-sign-space { height: 76px; }
.mm-pdf-footer { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin-top: 20px; padding-top: 8px; border-top: 1px solid color-mix(in srgb, currentColor 18%, transparent); font-size: 11px; color: color-mix(in srgb, CanvasText 65%, Canvas); }
@media print {
  body { background: Canvas; padding: 0; }
  .mm-pdf-no-print { display: none !important; }
  .mm-pdf-sheet { border: 0; border-radius: 0; padding: 0; max-width: none; }
}
`;

/**
 * Builds a complete, XSS-escaped, CSP-safe standalone HTML document for A4 PDF export.
 * Zero inline `<script>`, zero inline `style="..."` attributes, zero unauthenticated media URLs or tickets.
 */
export function buildMeetingMinutesPrintHtml(
  model: MeetingMinutesPrintModel,
  options?: BuildMeetingMinutesPrintHtmlOptions,
): string {
  const copy = MEETING_MINUTES_PRINT_COPY[model.locale];
  // Fail closed: external stylesheet links require an explicit origin so cross-origin links can never be emitted.
  const filteredLinks =
    typeof options?.origin === 'string' && options.origin.trim() !== ''
      ? sameOriginStylesheetHrefs(options.stylesheetHrefs ?? [], options.origin)
      : [];
  const useInlineFallback = options?.includeInlineFallbackStyle ?? filteredLinks.length === 0;
  const cspContent = useInlineFallback
    ? "default-src 'none'; style-src 'self' 'unsafe-inline'; font-src 'self'"
    : "default-src 'none'; style-src 'self'; font-src 'self'";
  const linkTags = filteredLinks
    .map((href) => `<link rel="stylesheet" href="${escapeHtml(href)}">`)
    .join('\n');

  const participantsHtml = model.participants
    .map((p) => {
      const label = p.isRecorder ? `${p.name} (${copy.recorderRole})` : p.name;
      return `<li>${escapeHtml(label)}</li>`;
    })
    .join('');

  const otherAttendeesHtml = model.otherAttendees
    ? `<p class="mm-pdf-other-attendees">${escapeHtml(copy.otherAttendeesNote)}: ${escapeHtml(copy.dots)}</p>`
    : '';

  const draftBadgeHtml = model.showDraftWatermark
    ? `<span class="mm-pdf-badge mm-pdf-badge-draft">${escapeHtml(copy.draftBadge)}</span>`
    : `<span class="mm-pdf-badge">${escapeHtml(copy.publishedBadge)}</span>`;

  const watermarkHtml = model.showDraftWatermark
    ? `<p class="mm-pdf-watermark-stamp" data-testid="minutes-pdf-draft-watermark">${escapeHtml(copy.draftWatermark)}</p>`
    : '';

  const durationRowHtml = model.durationLabel
    ? `<dt>${escapeHtml(copy.metaDuration)}</dt><dd>${escapeHtml(model.durationLabel)}</dd>`
    : '';

  let bodyHtml: string;
  if (!model.canRenderBody) {
    const noticeText =
      model.draftBlockedReason === 'tainted_or_unread' ? copy.taintedDraftNotice : copy.unpublishedBodyNotice;
    bodyHtml = `<div class="mm-pdf-notice" role="status">${escapeHtml(noticeText)}</div>`;
  } else {
    const summaryContentHtml =
      model.sections.length === 0
        ? `<p class="mm-pdf-paragraph">${escapeHtml(copy.emptySummary)}</p>`
        : model.sections
            .map((section, idx) => {
              const heading = section.title ? `<h3 class="mm-pdf-subsection-title">${idx + 1}. ${escapeHtml(section.title)}</h3>` : '';
              return `<div class="mm-pdf-subsection">${heading}<p class="mm-pdf-paragraph">${escapeHtml(section.text)}</p></div>`;
            })
            .join('');

    const bilingualSummaryHtml =
      model.displayMode === 'bilingual' && model.translatedSections.length > 0
        ? `<div class="mm-pdf-translation-box"${model.translatedLang ? ` lang="${escapeHtml(model.translatedLang)}"` : ''}><p class="mm-pdf-subsection-title">${escapeHtml(copy.sectionTranslation)}</p>${model.translatedSections
            .map((s) => `<p class="mm-pdf-paragraph">${escapeHtml(s.text)}</p>`)
            .join('')}</div>`
        : '';

    const decisionsHtml =
      model.decisions.length === 0
        ? `<p class="mm-pdf-paragraph">${escapeHtml(copy.emptyDecisions)}</p>`
        : `<ul class="mm-pdf-decisions">${model.decisions
            .map((d) => {
              const tr =
                d.translatedText && model.translatedLang
                  ? `<span class="mm-pdf-translation-line" lang="${escapeHtml(model.translatedLang)}">${escapeHtml(d.translatedText)}</span>`
                  : d.translatedText
                    ? `<span class="mm-pdf-translation-line">${escapeHtml(d.translatedText)}</span>`
                    : '';
              return `<li class="mm-pdf-decision-item"><span>${escapeHtml(d.text)}</span>${tr}</li>`;
            })
            .join('')}</ul>`;

    const actionsHtml =
      model.actions.length === 0
        ? `<p class="mm-pdf-paragraph">${escapeHtml(copy.emptyActions)}</p>`
        : `<table class="mm-pdf-table"><thead><tr><th class="mm-pdf-col-no" scope="col">${escapeHtml(copy.colNo)}</th><th scope="col">${escapeHtml(copy.colTask)}</th><th class="mm-pdf-col-owner" scope="col">${escapeHtml(copy.colOwner)}</th><th class="mm-pdf-col-due" scope="col">${escapeHtml(copy.colDue)}</th></tr></thead><tbody>${model.actions
            .map((a, idx) => {
              const tr =
                a.translatedTitle && model.translatedLang
                  ? `<span class="mm-pdf-translation-line" lang="${escapeHtml(model.translatedLang)}">${escapeHtml(a.translatedTitle)}</span>`
                  : a.translatedTitle
                    ? `<span class="mm-pdf-translation-line">${escapeHtml(a.translatedTitle)}</span>`
                    : '';
              return `<tr><td class="mm-pdf-col-no">${idx + 1}</td><td><span>${escapeHtml(a.title)}</span>${tr}</td><td class="mm-pdf-col-owner">${escapeHtml(a.owner ?? copy.dots)}</td><td class="mm-pdf-col-due">${escapeHtml(a.due ?? copy.dots)}</td></tr>`;
            })
            .join('')}</tbody></table>`;

    bodyHtml = `
<section class="mm-pdf-section">
  <h2 class="mm-pdf-section-title">${escapeHtml(copy.sectionSummary)}</h2>
  ${summaryContentHtml}
  ${bilingualSummaryHtml}
</section>
<section class="mm-pdf-section">
  <h2 class="mm-pdf-section-title">${escapeHtml(copy.sectionDecisions)}</h2>
  ${decisionsHtml}
</section>
<section class="mm-pdf-section">
  <h2 class="mm-pdf-section-title">${escapeHtml(copy.sectionActions)}</h2>
  ${actionsHtml}
</section>`;
  }

  const highlightsHtml =
    model.highlightsIndex.length > 0
      ? `
<section class="mm-pdf-section" data-testid="minutes-pdf-highlights-index">
  <h2 class="mm-pdf-section-title">${escapeHtml(copy.sectionHighlights)}</h2>
  <table class="mm-pdf-table">
    <thead>
      <tr>
        <th class="mm-pdf-col-time" scope="col">${escapeHtml(copy.colTime)}</th>
        <th class="mm-pdf-col-speaker" scope="col">${escapeHtml(copy.colSpeaker)}</th>
        <th scope="col">${escapeHtml(copy.colExcerpt)}</th>
        <th class="mm-pdf-col-marked" scope="col">${escapeHtml(copy.colMarkedBy)}</th>
      </tr>
    </thead>
    <tbody>
      ${model.highlightsIndex
        .map(
          (item) =>
            `<tr class="mm-pdf-highlight-row"><td class="mm-pdf-col-time">${escapeHtml(item.timestampRange)}</td><td class="mm-pdf-col-speaker">${escapeHtml(item.speaker)}</td><td>${escapeHtml(item.excerpt)}</td><td class="mm-pdf-col-marked">${escapeHtml(item.markedBy)}</td></tr>`,
        )
        .join('')}
    </tbody>
  </table>
</section>`
      : '';

  return `<!DOCTYPE html>
<html lang="${escapeHtml(model.sheetLang)}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${cspContent}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="light">
<title>${escapeHtml(model.documentTitle)} - ${escapeHtml(model.meetingTitle)}</title>
${linkTags}
${useInlineFallback ? `<style>${STANDALONE_FALLBACK_CSS}</style>` : ''}
</head>
<body class="mm-pdf-standalone-body">
<div class="mm-pdf-hint mm-pdf-no-print">${escapeHtml(copy.standalonePrintHint)}</div>
<article class="mm-pdf-sheet" lang="${escapeHtml(model.sheetLang)}">
  <header class="mm-pdf-letterhead">
    <p class="mm-pdf-org">${escapeHtml(model.orgName)}</p>
    <div class="mm-pdf-badges">
      <span class="mm-pdf-badge">${escapeHtml(model.visibilityLabel)}</span>
      ${draftBadgeHtml}
    </div>
  </header>
  <div class="mm-pdf-title-block">
    <h1 class="mm-pdf-doc-title">${escapeHtml(model.documentTitle)}</h1>
    <p class="mm-pdf-subject">${escapeHtml(copy.subjectPrefix)}: ${escapeHtml(model.meetingTitle)}</p>
    ${watermarkHtml}
  </div>
  <dl class="mm-pdf-meta">
    <dt>${escapeHtml(copy.metaDateTime)}</dt><dd>${escapeHtml(model.dateTimeLabel)}</dd>
    ${durationRowHtml}
    <dt>${escapeHtml(copy.metaPlace)}</dt><dd>${escapeHtml(model.place ?? copy.dots)}</dd>
    <dt>${escapeHtml(copy.metaVisibility)}</dt><dd>${escapeHtml(model.visibilityLabel)}</dd>
    <dt>${escapeHtml(copy.metaParticipants)}</dt>
    <dd>
      <ul class="mm-pdf-participants">${participantsHtml}</ul>
      ${otherAttendeesHtml}
    </dd>
  </dl>
  ${bodyHtml}
  ${highlightsHtml}
  <section class="mm-pdf-signatures" aria-label="${escapeHtml(copy.signSectionLabel)}">
    <div>
      <p class="mm-pdf-sign-role">${escapeHtml(copy.signRecorder)}</p>
      <p class="mm-pdf-sign-hint">${escapeHtml(copy.signHint)}</p>
      <div class="mm-pdf-sign-space"></div>
    </div>
    <div>
      <p class="mm-pdf-sign-role">${escapeHtml(copy.signChair)}</p>
      <p class="mm-pdf-sign-hint">${escapeHtml(copy.signHint)}</p>
      <div class="mm-pdf-sign-space"></div>
    </div>
  </section>
  <footer class="mm-pdf-footer">
    <span>${escapeHtml(copy.footerGenerated)}</span>
    <span>${escapeHtml(copy.footerTimezone)}</span>
  </footer>
</article>
</body>
</html>`;
}

function asciiSlug(raw: string | null | undefined, maxLen = 40): string {
  const clean = sanitizePrintInline(raw);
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

/** Builds a safe, ASCII-clean filename for the meeting minutes export using Vietnam date (Asia/Ho_Chi_Minh). */
export function meetingMinutesPdfFilename(
  meeting: {
    readonly startedAt?: string | null | undefined;
    readonly createdAt?: string | null | undefined;
    readonly title?: string | null | undefined;
    readonly id?: string | null | undefined;
  },
  extension: 'html' | 'pdf' = 'html',
): string {
  const moment = parseVnMoment(meeting.startedAt) ?? parseVnMoment(meeting.createdAt);
  const datePart = moment ? `${moment.year}-${moment.month}-${moment.day}` : 'undated';
  const titleSlug = asciiSlug(meeting.title, 36);
  const idSlug = asciiSlug(meeting.id, 8);
  const suffix = titleSlug !== '' ? titleSlug : idSlug !== '' ? idSlug : 'meeting';
  const ext = extension === 'pdf' ? 'pdf' : 'html';
  return `bien-ban-cuoc-hop-${datePart}-${suffix}.${ext}`;
}

/**
 * Opens the printable meeting minutes document in a new tab (Blob URL, opener cleared, location.replace)
 * and falls back to downloading an offline standalone HTML file when popups are blocked.
 * Returns true when a print tab opened, false when the HTML download fallback ran.
 */
export function openPrintableMeetingMinutes(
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
  const dlUrl = URL.createObjectURL(dlBlob);
  const anchor = document.createElement('a');
  anchor.href = dlUrl;
  anchor.download = fallbackFilename;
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
    URL.revokeObjectURL(dlUrl);
  }, BLOB_REVOKE_DELAY_MS);
  return false;
}
