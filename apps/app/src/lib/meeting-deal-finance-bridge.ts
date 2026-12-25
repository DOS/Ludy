// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic Deal-Stalled meeting risk engine and Payment Promise -> Finance bridge (#12445).
// Pure client-side logic: zero backend migrations, 100% AI-off compatible, ADR-0047 published-only Finance bridge,
// Vietnam UTC+7 calendar day math, and @ludy/l10n-vn Decimal money arithmetic (zero JS float math).
import {
  CRM_ACTIVITY_TITLE_MAX,
  vietnamDate,
  vietnamToday,
  type MeetingResults,
} from '@ludy/kernel-contract';
import { money, toMoney, type DecimalValue } from '@ludy/l10n-vn';
import {
  ACCEPTANCE_SEARCH_DESCRIPTION_MAX,
  ACCEPTANCE_SEARCH_REFERENCE_MAX,
  parseSalesInvoiceHandoffSearch,
  type SalesInvoiceHandoffSearch,
} from './project-acceptance-pdf.ts';

export type BridgeLocale = 'vi' | 'en';

export type DealMeetingRiskCode =
  | 'past_expected_close'
  | 'unclosed_meeting_actions'
  | 'unresolved_pricing_objection'
  | 'no_next_step_after_meeting';

export type DealMeetingRiskLevel = 'none' | 'warning' | 'high';

export interface DealRiskSnapshot {
  id: string;
  partyId?: string | null | undefined;
  partyName?: string | null | undefined;
  title?: string | null | undefined;
  stageKind: string;
  expectedClose: string | null;
  updatedAt: string | null;
  closedAt?: string | null | undefined;
}

export interface DealRiskMeetingSnapshot {
  meetingId: string;
  title: string;
  startedAt: string | null;
  openItems?: number | undefined;
  decisions?: number | undefined;
  /** True when the meeting already has an accepted/published next step logged (suppresses false "no next step" alerts). */
  hasConfirmedNextStep?: boolean | undefined;
  publishedSummary?: string | null | undefined;
  publishedDecisions?: readonly string[] | undefined;
}

export interface EvaluateDealMeetingRiskInput {
  deal: DealRiskSnapshot | null | undefined;
  meetings: readonly DealRiskMeetingSnapshot[];
  now?: Date | undefined;
  locale?: BridgeLocale | undefined;
}

export interface DealMeetingRiskResult {
  risk: DealMeetingRiskLevel;
  reasons: readonly DealMeetingRiskCode[];
  primaryReason: DealMeetingRiskCode | null;
  latestMeeting: DealRiskMeetingSnapshot | null;
  latestMeetingDay: string | null;
  daysSinceLatestMeeting: number | null;
  totalOpenItems: number;
  daysPastExpectedClose: number | null;
  suggestedTaskTitle: string;
  suggestedDueDate: string;
}

export interface ParsedMeetingMoneyAmount {
  amount: string;
  currency: string;
  isNonVnd: boolean;
}

export interface ExtractedPaymentPromise {
  id: string;
  sourceKind: 'decision' | 'action_item';
  sourceId: string | null;
  citedText: string;
  amount: string | null;
  currency: string;
  isNonVnd: boolean;
  dueDate: string | null;
}

export interface PaymentPromiseExtractionResult {
  promises: readonly ExtractedPaymentPromise[];
  hasUnpublishedDraftPromises: boolean;
}

export interface DealFinanceBridgeCopy {
  stalled: {
    heading: string;
    highBadge: string;
    warningBadge: string;
    reasons: Record<DealMeetingRiskCode, string>;
    summaryDaysSince: (days: number, meetingTitle: string) => string;
    summaryOpenItems: (count: number) => string;
    summaryPastClose: (days: number) => string;
    createTaskButton: string;
    hideTaskButton: string;
    vyFollowUpButton: string;
    copyStarterButton: string;
    copiedStarterStatus: string;
    copyStarterFailedStatus: string;
    openDealLink: string;
    viewerReadOnlyNote: string;
    taskTitleLabel: string;
    taskDueDateLabel: string;
    taskSubmitButton: string;
    taskCancelButton: string;
    taskTitleRequiredError: string;
    taskPartyMissingError: string;
    taskCreatedToast: string;
    taskCreatedBadge: string;
    hubStripHeading: string;
    defaultTaskPrefix: string;
  };
  paymentPromise: {
    title: string;
    desc: string;
    recommendedBadge: string;
    draftOnlyBadge: string;
    publishFirstNote: string;
    citedLabel: string;
    amountLabel: string;
    dueDateLabel: string;
    nonVndWarning: (currency: string) => string;
    nonVndOrgWarning: (invoiceCurrency: string) => string;
    vatExcludeNote: string;
    createInvoiceDraftButton: string;
    openPaymentRemindersButton: string;
    invoiceDescPrefix: string;
    meetingRefPrefix: string;
  };
}

export const DEAL_STALLED_NO_NEXT_STEP_DAYS = 3;
export const DEAL_STALLED_UNCLOSED_ACTIONS_DAYS = 2;
export const DEAL_STALLED_HIGH_RISK_DAYS = 7;

const ZERO_MONEY = money('0');
const MAX_PROMISE_MONEY = money('999999999999');
const THOUSAND_MULTIPLIER = money('1000');
const MILLION_MULTIPLIER = money('1000000');
const BILLION_MULTIPLIER = money('1000000000');
const ONE_MULTIPLIER = money('1');

const DAY_MS = 86_400_000;
const EN_LOCALE_RE = /^en(?:-|$)/i;
const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const LINE_BREAK_OR_SPACE_CTRL_RE = /[\t\n\r\v\f\u0085\u2028\u2029]+/gu;
const UNSAFE_DISPLAY_RE =
  /(\u{1F3F4}[\u{E0030}-\u{E0039}\u{E0061}-\u{E007A}]{2,6}\u{E007F})|((?!\u200D)\p{Cf}|(?<!\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?)\u200D|\u200D(?!\p{Extended_Pictographic})|\p{Cc}|\p{Cs}|[\u115F\u1160\u17B4\u17B5\u180B-\u180F\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]|\u034F)/gu;
const VARIATION_SELECTORS_RE = /[\uFE00-\uFE0F]/gu;
const WHITESPACE_RUN_RE = /\s+/gu;

export const DEAL_FINANCE_BRIDGE_COPY: Record<BridgeLocale, DealFinanceBridgeCopy> = {
  vi: {
    stalled: {
      heading: 'Cảnh báo chậm tiến độ sau cuộc họp',
      highBadge: 'Cần xử lý ngay',
      warningBadge: 'Cần theo sát',
      reasons: {
        past_expected_close: 'Đã quá ngày dự kiến chốt',
        unclosed_meeting_actions: 'Còn việc mở từ cuộc họp',
        unresolved_pricing_objection: 'Chưa chốt vướng mắc giá/ngân sách',
        no_next_step_after_meeting: 'Chưa có bước tiếp theo sau cuộc họp',
      },
      summaryDaysSince: (days, meetingTitle) =>
        days <= 0
          ? `Cuộc họp gần nhất hôm nay: "${meetingTitle}".`
          : `Đã ${days} ngày kể từ cuộc họp "${meetingTitle}".`,
      summaryOpenItems: (count) => `Còn ${count} đầu việc đã công bố chưa khép lại.`,
      summaryPastClose: (days) => `Đã quá ngày dự kiến chốt ${days} ngày.`,
      createTaskButton: 'Tạo việc theo sát',
      hideTaskButton: 'Đóng biểu mẫu',
      vyFollowUpButton: 'Soạn email theo sát qua Vy',
      copyStarterButton: 'Sao chép mẫu theo sát',
      copiedStarterStatus: 'Đã sao chép mẫu theo sát vào bộ nhớ tạm.',
      copyStarterFailedStatus: 'Không thể sao chép mẫu theo sát.',
      openDealLink: 'Mở cơ hội bán hàng',
      viewerReadOnlyNote: 'Tài khoản chỉ xem không thể tạo việc hoặc gửi nội dung theo sát.',
      taskTitleLabel: 'Tiêu đề việc theo sát',
      taskDueDateLabel: 'Hạn hoàn thành',
      taskSubmitButton: 'Lưu việc theo sát',
      taskCancelButton: 'Hủy',
      taskTitleRequiredError: 'Vui lòng nhập tiêu đề việc theo sát.',
      taskPartyMissingError: 'Chưa xác định khách hàng của cơ hội này nên chưa thể tạo việc theo sát.',
      taskCreatedToast: 'Đã tạo việc theo sát cho cơ hội.',
      taskCreatedBadge: 'Đã tạo việc theo sát',
      hubStripHeading: 'Cơ hội đang có rủi ro chậm tiến độ',
      defaultTaskPrefix: 'Theo sát sau cuộc họp',
    },
    paymentPromise: {
      title: 'Cam kết thanh toán',
      desc: 'Trích xuất cam kết thanh toán từ biên bản đã công bố để lập hóa đơn nháp hoặc theo dõi thu nợ (người dùng tự duyệt).',
      recommendedBadge: 'Đề xuất',
      draftOnlyBadge: 'Chỉ nháp',
      publishFirstNote:
        'Phát hiện cam kết thanh toán trong bản nháp chưa công bố. Hãy công bố biên bản trước khi chuyển sang Kế toán.',
      citedLabel: 'Trích từ biên bản đã công bố',
      amountLabel: 'Số tiền',
      dueDateLabel: 'Hạn thanh toán',
      nonVndWarning: (currency) =>
        `Cam kết bằng ${currency}: không tự điền đơn giá VND. Vui lòng kiểm tra và quy đổi tỷ giá trên màn hình Hóa đơn bán ra.`,
      nonVndOrgWarning: (invoiceCurrency) =>
        `Tổ chức đang dùng đơn vị tiền tệ ${invoiceCurrency}: không tự điền đơn giá VND. Vui lòng kiểm tra và nhập lại số tiền trên màn hình Hóa đơn bán ra.`,
      vatExcludeNote:
        'Lưu ý: Đơn giá điền sẵn chưa gồm thuế GTGT (VAT), vui lòng kiểm tra mức thuế và tổng tiền đã thống nhất trước khi lưu hóa đơn nháp.',
      createInvoiceDraftButton: 'Lập hóa đơn nháp',
      openPaymentRemindersButton: 'Nhắc thu nợ (AR)',
      invoiceDescPrefix: 'Cam kết thanh toán',
      meetingRefPrefix: 'Họp',
    },
  },
  en: {
    stalled: {
      heading: 'Deal-stalled meeting risk signal',
      highBadge: 'Action needed',
      warningBadge: 'Needs follow-up',
      reasons: {
        past_expected_close: 'Past expected close date',
        unclosed_meeting_actions: 'Open meeting action items',
        unresolved_pricing_objection: 'Unresolved pricing or budget objection',
        no_next_step_after_meeting: 'No next step logged after meeting',
      },
      summaryDaysSince: (days, meetingTitle) =>
        days <= 0
          ? `Latest meeting was today: "${meetingTitle}".`
          : `${days} days since the latest meeting "${meetingTitle}".`,
      summaryOpenItems: (count) => `${count} published meeting action item(s) still open.`,
      summaryPastClose: (days) => `${days} day(s) past expected close date.`,
      createTaskButton: 'Create follow-up task',
      hideTaskButton: 'Close form',
      vyFollowUpButton: 'Draft follow-up email with Vy',
      copyStarterButton: 'Copy follow-up starter',
      copiedStarterStatus: 'Follow-up starter copied to clipboard.',
      copyStarterFailedStatus: 'Could not copy follow-up starter.',
      openDealLink: 'Open deal',
      viewerReadOnlyNote: 'Read-only viewers cannot create follow-up tasks or send messages.',
      taskTitleLabel: 'Follow-up task title',
      taskDueDateLabel: 'Due date',
      taskSubmitButton: 'Save follow-up task',
      taskCancelButton: 'Cancel',
      taskTitleRequiredError: 'Enter a follow-up task title.',
      taskPartyMissingError: 'Customer record is missing for this deal; cannot create a follow-up task.',
      taskCreatedToast: 'Follow-up task created on this deal.',
      taskCreatedBadge: 'Follow-up created',
      hubStripHeading: 'Linked deal is at risk of stalling',
      defaultTaskPrefix: 'Follow up after meeting',
    },
    paymentPromise: {
      title: 'Payment commitment',
      desc: 'Extracts payment commitments from published minutes to prefill a draft sales invoice or review AR reminders (human-approved).',
      recommendedBadge: 'Recommended',
      draftOnlyBadge: 'Draft only',
      publishFirstNote:
        'A payment commitment was detected in unpublished draft minutes. Publish minutes first before handing off to Finance.',
      citedLabel: 'Cited from published minutes',
      amountLabel: 'Amount',
      dueDateLabel: 'Promised date',
      nonVndWarning: (currency) =>
        `Commitment is in ${currency}: VND unit price is not auto-filled. Review and convert on the Sales Invoices screen.`,
      nonVndOrgWarning: (invoiceCurrency) =>
        `Organization invoices use ${invoiceCurrency}: VND unit price is not auto-filled. Review and enter the amount on the Sales Invoices screen.`,
      vatExcludeNote:
        'Note: Prefilled unit price excludes VAT; review the tax rate and agreed total before saving the draft invoice.',
      createInvoiceDraftButton: 'Create draft invoice',
      openPaymentRemindersButton: 'Payment reminders (AR)',
      invoiceDescPrefix: 'Payment commitment',
      meetingRefPrefix: 'Meeting',
    },
  },
};

export function resolveBridgeLocale(locale: string | null | undefined): BridgeLocale {
  return typeof locale === 'string' && EN_LOCALE_RE.test(locale.trim()) ? 'en' : 'vi';
}

export function getDealFinanceBridgeCopy(locale: BridgeLocale): DealFinanceBridgeCopy {
  return DEAL_FINANCE_BRIDGE_COPY[locale];
}

function sliceCodePoints(text: string, maxChars: number): string {
  if (!Number.isFinite(maxChars) || maxChars <= 0) return '';
  const limit = Math.floor(maxChars);
  if (text.length <= limit) return text;
  let out = '';
  let count = 0;
  for (const ch of text) {
    if (count >= limit || out.length + ch.length > limit) break;
    out += ch;
    count += 1;
  }
  return out.trimEnd();
}

export function sanitizeBridgeText(raw: string | null | undefined, maxChars?: number): string {
  if (typeof raw !== 'string' || raw === '') return '';
  const cleaned = raw
    .replace(LINE_BREAK_OR_SPACE_CTRL_RE, ' ')
    .replace(UNSAFE_DISPLAY_RE, (_match, emojiTagSeq: string | undefined) => emojiTagSeq ?? '')
    .normalize('NFC')
    .replace(WHITESPACE_RUN_RE, ' ')
    .trim();
  if (cleaned.replace(VARIATION_SELECTORS_RE, '').trim() === '') return '';
  return maxChars !== undefined ? sliceCodePoints(cleaned, maxChars) : cleaned;
}

function normalizeAsciiCorpus(raw: string): string {
  return raw
    .replace(/[\u2018\u2019\u02BC]/g, "'")
    .replace(/Đ/g, 'D')
    .replace(/đ/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

// Split clauses on newlines, semicolons, parentheses, and commas/periods NOT flanked by digits on both sides
// (protects numeric separators like "25.000.000", "15,000,000", "1,5" while splitting "đợt 1, cam kết", "(đã đặt cọc 50 triệu)", and "30/12/2026. Khách").
const CLAUSE_SPLIT_RE = /(?:\r?\n|;|[()]|[.,](?!\d)|(?<!\d)[.,])+/u;

function splitPromiseClauses(text: string): string[] {
  return text
    .split(CLAUSE_SPLIT_RE)
    .map((part) => part.trim())
    .filter(Boolean);
}

/** Validates a real calendar date (YYYY-MM-DD), rejecting impossible dates like 2026-02-30. */
export function validateIsoCalendarDay(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = ISO_DAY_RE.exec(trimmed);
  if (!match?.[1] || !match[2] || !match[3]) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    return null;
  }
  return trimmed;
}

function formatValidCalendarDay(y: number, m: number, d: number): string | null {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return null;
  if (y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    return null;
  }
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** Converts an ISO timestamp or YYYY-MM-DD string into a Vietnam (UTC+7) calendar day (YYYY-MM-DD). */
export function toVietnamCalendarDay(raw: string | Date | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  if (raw instanceof Date) {
    return Number.isFinite(raw.getTime()) ? vietnamToday(raw) : null;
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (ISO_DAY_RE.test(trimmed)) {
    return validateIsoCalendarDay(trimmed);
  }
  const normalized = trimmed.replace(/(\.\d{3})\d+/, '$1');
  const ms = Date.parse(normalized);
  if (!Number.isFinite(ms)) return null;
  return vietnamDate(new Date(ms));
}

/** Exact Vietnam calendar-day difference: `laterDay - earlierDay` in whole days. */
export function vietnamDaysBetween(earlierDay: string, laterDay: string): number {
  const validEarlier = validateIsoCalendarDay(earlierDay);
  const validLater = validateIsoCalendarDay(laterDay);
  if (!validEarlier || !validLater) return 0;
  const [ey, em, ed] = validEarlier.split('-').map(Number);
  const [ly, lm, ld] = validLater.split('-').map(Number);
  const eMs = Date.UTC(ey!, em! - 1, ed!);
  const lMs = Date.UTC(ly!, lm! - 1, ld!);
  return Math.round((lMs - eMs) / DAY_MS);
}

/** Adds whole calendar days to a validated YYYY-MM-DD string. */
export function addCalendarDays(isoDay: string, offsetDays: number): string {
  const valid = validateIsoCalendarDay(isoDay);
  if (!valid) return isoDay;
  const [y, m, d] = valid.split('-').map(Number);
  const next = new Date(Date.UTC(y!, m! - 1, d!) + offsetDays * DAY_MS);
  return next.toISOString().slice(0, 10);
}

function parseTimestampMs(raw: string | null | undefined): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const normalized = trimmed.replace(/(\.\d{3})\d+/, '$1');
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

const PRICING_OBJECTION_PATTERNS: readonly RegExp[] = [
  /(?<!\b(?:danh|chuyen|quoc)\s)\bgia\s+(?:hoi\s+)?cao\b/,
  /\bvuong mac\s+(?:ve\s+)?gia(?!\s+han\b)\b/,
  /\bchi phi\s+(?:hoi\s+)?cao\b/,
  /\bvuot\s+ngan sach\b/,
  /\bngan sach\s+(?:khong du|han che|thap|vuot)\b/,
  /\bxin\s+giam gia\b/,
  /\byeu cau\s+(?:giam gia|chiet khau)\b/,
  /\bde nghi\s+(?:giam gia|chiet khau)\b/,
  /\bcan nhac\s+(?:ve\s+)?(?:gia(?!\s+han\b)|chi phi|ngan sach)\b/,
  /\bchua chot\s+(?:duoc\s+)?gia(?!\s+han\b)\b/,
  /\bphan doi\s+gia(?!\s+han\b)\b/,
  /\bpricing objection\b/,
  /\bprice objection\b/,
  /\bpricing concern\b/,
  /\btoo expensive\b/,
  /\bover budget\b/,
  /\bbudget concern\b/,
  /\bbudget constraint\b/,
  /\bdiscount request\b/,
  /\basked for a? ?discount\b/,
];

const PRICING_RESOLUTION_PATTERNS: readonly RegExp[] = [
  /\bda chot gia\b/,
  /\bdong y gia\b/,
  /\bchot bao gia\b/,
  /\bxac nhan bao gia\b/,
  /\bda ky hop dong\b/,
  /\bthong nhat gia\b/,
  /\bagreed on price\b/,
  /\bapproved pricing\b/,
  /\bpricing approved\b/,
  /\bconfirmed next step\b/,
  /\bsigned contract\b/,
];

const PRICING_NEGATION_WINDOW_RE =
  /(?:^|\s)(?:khong|chua|het|no|not|never|without|zero|unable|cannot|can't|haven't|hasn't|didn't|won't)(?:\s+(?!(?:vi|do|boi|nhung|song|tuy|because|since|due|but|however|although|though)\b)[a-z0-9']+){0,4}$/;

function hasUnnegatedPatternInClause(normClause: string, patterns: readonly RegExp[]): boolean {
  for (const re of patterns) {
    const m = re.exec(normClause);
    if (!m) continue;
    const prefix = normClause.slice(0, m.index).trimEnd();
    if (PRICING_NEGATION_WINDOW_RE.test(prefix)) continue;
    return true;
  }
  return false;
}

function sanitizeMultilineBridgeText(raw: string | null | undefined): string {
  if (typeof raw !== 'string' || raw === '') return '';
  return raw
    .split(/\r?\n/)
    .map((line) => sanitizeBridgeText(line))
    .filter(Boolean)
    .join('\n');
}

function hasUnresolvedPricingObjection(meetings: readonly DealRiskMeetingSnapshot[]): boolean {
  const publishedChunks: string[] = [];
  for (const m of meetings) {
    if (m.publishedSummary) {
      const clean = sanitizeMultilineBridgeText(m.publishedSummary);
      if (clean) publishedChunks.push(clean);
    }
    for (const decision of m.publishedDecisions ?? []) {
      const clean = sanitizeMultilineBridgeText(decision);
      if (clean) publishedChunks.push(clean);
    }
  }
  if (publishedChunks.length === 0) return false;

  let matchedObjection = false;
  let matchedResolution = false;
  for (const chunk of publishedChunks) {
    for (const clause of splitPromiseClauses(chunk)) {
      const normClause = normalizeAsciiCorpus(clause);
      if (!normClause) continue;
      if (!matchedObjection && hasUnnegatedPatternInClause(normClause, PRICING_OBJECTION_PATTERNS)) {
        matchedObjection = true;
      }
      if (!matchedResolution && hasUnnegatedPatternInClause(normClause, PRICING_RESOLUTION_PATTERNS)) {
        matchedResolution = true;
      }
    }
  }
  return matchedObjection && !matchedResolution;
}

/**
 * Evaluates deterministic Deal-Stalled / Next-Step meeting risk signals using Vietnam UTC+7 day boundaries.
 * Closed, won, or lost deals ALWAYS return `risk: 'none'`.
 */
export function evaluateDealMeetingRisk(
  input: EvaluateDealMeetingRiskInput,
  localeArg?: BridgeLocale,
): DealMeetingRiskResult {
  const locale: BridgeLocale =
    localeArg === 'en' || localeArg === 'vi'
      ? localeArg
      : input.locale === 'en' || input.locale === 'vi'
        ? input.locale
        : 'vi';
  const now = input.now ?? new Date();
  const todayVn = vietnamToday(now);
  const suggestedDueDate = addCalendarDays(todayVn, 2);

  const empty: DealMeetingRiskResult = {
    risk: 'none',
    reasons: [],
    primaryReason: null,
    latestMeeting: null,
    latestMeetingDay: null,
    daysSinceLatestMeeting: null,
    totalOpenItems: 0,
    daysPastExpectedClose: null,
    suggestedTaskTitle: '',
    suggestedDueDate,
  };

  const deal = input.deal;
  if (!deal) return empty;
  if (deal.stageKind !== 'open' || Boolean(deal.closedAt)) return empty;
  if (input.meetings.length === 0) return empty;

  let latestMeeting: DealRiskMeetingSnapshot | null = null;
  let latestMeetingMs: number | null = null;
  let totalOpenItems = 0;
  let hasStaleOpenActions = false;
  let hasAnyConfirmedNextStep = false;

  for (const meeting of input.meetings) {
    const openCount = typeof meeting.openItems === 'number' && Number.isFinite(meeting.openItems) && meeting.openItems > 0 ? Math.floor(meeting.openItems) : 0;
    totalOpenItems += openCount;
    if (meeting.hasConfirmedNextStep === true) {
      hasAnyConfirmedNextStep = true;
    }

    const meetingDay = toVietnamCalendarDay(meeting.startedAt);
    if (openCount > 0 && meetingDay !== null) {
      const daysOld = vietnamDaysBetween(meetingDay, todayVn);
      if (daysOld >= DEAL_STALLED_UNCLOSED_ACTIONS_DAYS) {
        hasStaleOpenActions = true;
      }
    }

    const ms = parseTimestampMs(meeting.startedAt);
    if (latestMeeting === null) {
      latestMeeting = meeting;
      latestMeetingMs = ms;
    } else if (ms !== null && (latestMeetingMs === null || ms > latestMeetingMs)) {
      latestMeeting = meeting;
      latestMeetingMs = ms;
    }
  }

  if (!latestMeeting) return empty;

  const latestMeetingDay = toVietnamCalendarDay(latestMeeting.startedAt);
  const daysSinceLatestMeeting = latestMeetingDay !== null ? vietnamDaysBetween(latestMeetingDay, todayVn) : null;

  const dealUpdatedMs = parseTimestampMs(deal.updatedAt);
  const dealUpdatedAfterLatestMeeting =
    dealUpdatedMs !== null && latestMeetingMs !== null
      ? dealUpdatedMs > latestMeetingMs
      : false;

  const expectedCloseDay = validateIsoCalendarDay(deal.expectedClose);
  const daysPastExpectedClose =
    expectedCloseDay !== null ? Math.max(0, vietnamDaysBetween(expectedCloseDay, todayVn)) : null;

  const reasons: DealMeetingRiskCode[] = [];

  if (daysPastExpectedClose !== null && daysPastExpectedClose > 0) {
    reasons.push('past_expected_close');
  }

  if (hasStaleOpenActions) {
    reasons.push('unclosed_meeting_actions');
  }

  if (
    totalOpenItems === 0 &&
    !hasAnyConfirmedNextStep &&
    !dealUpdatedAfterLatestMeeting &&
    hasUnresolvedPricingObjection(input.meetings)
  ) {
    reasons.push('unresolved_pricing_objection');
  }

  if (
    daysSinceLatestMeeting !== null &&
    daysSinceLatestMeeting >= DEAL_STALLED_NO_NEXT_STEP_DAYS &&
    totalOpenItems === 0 &&
    !hasAnyConfirmedNextStep &&
    !dealUpdatedAfterLatestMeeting
  ) {
    reasons.push('no_next_step_after_meeting');
  }

  const cleanMeetingTitle = sanitizeBridgeText(latestMeeting.title, 180);
  const defaultTaskPrefix = DEAL_FINANCE_BRIDGE_COPY[locale].stalled.defaultTaskPrefix;
  const suggestedTaskTitle = sanitizeBridgeText(
    cleanMeetingTitle
      ? `${defaultTaskPrefix}: ${cleanMeetingTitle}`
      : defaultTaskPrefix,
    CRM_ACTIVITY_TITLE_MAX,
  );

  if (reasons.length === 0) {
    return {
      ...empty,
      latestMeeting,
      latestMeetingDay,
      daysSinceLatestMeeting,
      totalOpenItems,
      daysPastExpectedClose,
      suggestedTaskTitle,
    };
  }

  const risk: DealMeetingRiskLevel =
    reasons.includes('past_expected_close') ||
    reasons.length >= 2 ||
    (daysSinceLatestMeeting !== null && daysSinceLatestMeeting >= DEAL_STALLED_HIGH_RISK_DAYS)
      ? 'high'
      : 'warning';

  return {
    risk,
    reasons,
    primaryReason: reasons[0] ?? null,
    latestMeeting,
    latestMeetingDay,
    daysSinceLatestMeeting,
    totalOpenItems,
    daysPastExpectedClose,
    suggestedTaskTitle,
    suggestedDueDate,
  };
}

/** Builds a localized suggested task title for the inline follow-up form. */
export function buildSuggestedFollowUpTaskTitle(
  meetingTitle: string | null | undefined,
  locale: BridgeLocale,
): string {
  const prefix = DEAL_FINANCE_BRIDGE_COPY[locale].stalled.defaultTaskPrefix;
  const clean = sanitizeBridgeText(meetingTitle, 180);
  return sanitizeBridgeText(clean ? `${prefix}: ${clean}` : prefix, CRM_ACTIVITY_TITLE_MAX);
}

/** Builds a deterministic, AI-off follow-up email starter for clipboard copy (never auto-sent). */
export function buildDealFollowUpEmailStarter(input: {
  locale: BridgeLocale;
  dealTitle: string | null | undefined;
  partyName: string | null | undefined;
  meetingTitle: string | null | undefined;
  meetingDay: string | null | undefined;
  primaryReason: DealMeetingRiskCode | null;
}): string {
  const deal = sanitizeBridgeText(input.dealTitle, 120);
  const party = sanitizeBridgeText(input.partyName, 120);
  const meeting = sanitizeBridgeText(input.meetingTitle, 120);
  const day = input.meetingDay ? input.meetingDay.split('-').reverse().join('/') : '';

  if (input.locale === 'en') {
    const greeting = party ? `Hello ${party} team,` : 'Hello,';
    const subject = deal ? `Subject: Follow-up on ${deal}` : 'Subject: Follow-up after our meeting';
    const meetingLine = meeting
      ? `Following up on our meeting "${meeting}"${day ? ` (${day})` : ''}.`
      : 'Following up on our recent meeting.';
    const askLine =
      input.primaryReason === 'unresolved_pricing_objection'
        ? 'Could we review the pricing and budget options together so we can finalize the next step?'
        : input.primaryReason === 'unclosed_meeting_actions'
          ? 'Checking in on the open action items from our meeting so we can keep things moving smoothly.'
          : 'Could you share an update on the next step and a good time to reconnect this week?';
    return `${subject}\n\n${greeting}\n\n${meetingLine}\n${askLine}\n\nBest regards,`;
  }

  const greeting = party ? `Kính gửi anh/chị ${party},` : 'Kính gửi anh/chị,';
  const subject = deal ? `Tiêu đề: Theo sát tiến độ ${deal}` : 'Tiêu đề: Theo sát sau cuộc họp gần đây';
  const meetingLine = meeting
    ? `Em xin phép theo sát sau buổi họp "${meeting}"${day ? ` ngày ${day}` : ''}.`
    : 'Em xin phép theo sát tiến độ sau buổi họp gần đây của hai bên.';
  const askLine =
    input.primaryReason === 'unresolved_pricing_objection'
      ? 'Anh/chị cho em xin thêm phản hồi về phương án chi phí và ngân sách để bên em điều chỉnh phù hợp nhất ạ.'
      : input.primaryReason === 'unclosed_meeting_actions'
        ? 'Em gửi lời nhắc nhẹ về các đầu việc đã thống nhất trong buổi họp để hai bên kịp tiến độ triển khai ạ.'
        : 'Anh/chị cho em xin cập nhật bước tiếp theo và khung giờ thuận tiện để trao đổi thêm trong tuần này ạ.';
  return `${subject}\n\n${greeting}\n\n${meetingLine}\n${askLine}\n\nTrân trọng,`;
}

// --- Money-safe decimal parsing via @ludy/l10n-vn (zero JS float arithmetic) ---

// Require non-zero leading group (`[1-9]\d{0,2}`) in thousands patterns so zero-led 3-digit decimals ("0,125 tỷ", "0.125 tỷ")
// fall through to decimal parsing instead of being overstated by 1000x.
const VI_THOUSANDS_RE = /^[1-9]\d{0,2}(?:\.\d{3})+(?:,\d{1,4})?$/;
const EN_THOUSANDS_RE = /^[1-9]\d{0,2}(?:,\d{3})+(?:\.\d{1,4})?$/;
const SPACE_THOUSANDS_RE = /^[1-9]\d{0,2}(?:\s\d{3})+(?:[.,]\d{1,4})?$/;
const COMMA_DECIMAL_RE = /^\d+,\d{1,4}$/;
const PLAIN_DECIMAL_RE = /^\d+(?:\.\d{1,4})?$/;
const HALF_MULTIPLIER = money('0.5');

function parseCanonicalDecimalToken(rawToken: string): DecimalValue | null {
  const trimmed = rawToken.trim();
  if (trimmed === '') return null;
  if (/[eE+-]/.test(trimmed)) return null;

  let canonical: string | null = null;
  if (VI_THOUSANDS_RE.test(trimmed)) {
    canonical = trimmed.replace(/\./g, '').replace(',', '.');
  } else if (EN_THOUSANDS_RE.test(trimmed)) {
    canonical = trimmed.replace(/,/g, '');
  } else if (SPACE_THOUSANDS_RE.test(trimmed)) {
    canonical = trimmed.replace(/\s+/g, '').replace(',', '.');
  } else if (COMMA_DECIMAL_RE.test(trimmed)) {
    canonical = trimmed.replace(',', '.');
  } else if (PLAIN_DECIMAL_RE.test(trimmed)) {
    canonical = trimmed;
  }

  if (canonical === null) return null;
  try {
    const dec = money(canonical);
    if (!dec.isFinite()) return null;
    return dec;
  } catch {
    return null;
  }
}

function multiplierForScaleUnit(rawUnit: string | undefined): DecimalValue | null {
  if (!rawUnit) return ONE_MULTIPLIER;
  const u = normalizeAsciiCorpus(rawUnit);
  if (u === 'ty' || u === 'ti' || u === 'billion' || u === 'bn') return BILLION_MULTIPLIER;
  if (u === 'trieu' || u === 'tr' || u === 'million') return MILLION_MULTIPLIER;
  if (u === 'nghin' || u === 'ngan' || u === 'k') return THOUSAND_MULTIPLIER;
  return null;
}

// Complete active ISO 4217 currency codes (excluding VND) so every real foreign currency triggers the non-VND guard
// while Vietnamese bank/business acronyms (VCB, ACB, TCB, VAT, etc.) never cause false non-VND warnings.
const FOREIGN_ISO_CURRENCIES = new Set([
  'AED', 'AFN', 'ALL', 'AMD', 'ANG', 'AOA', 'ARS', 'AUD', 'AWG', 'AZN',
  'BAM', 'BBD', 'BDT', 'BGN', 'BHD', 'BIF', 'BMD', 'BND', 'BOB', 'BRL',
  'BSD', 'BTN', 'BWP', 'BYN', 'BZD', 'CAD', 'CDF', 'CHF', 'CLP', 'CNY',
  'COP', 'CRC', 'CUP', 'CVE', 'CZK', 'DJF', 'DKK', 'DOP', 'DZD', 'EGP',
  'ERN', 'ETB', 'EUR', 'FJD', 'FKP', 'GBP', 'GEL', 'GHS', 'GIP', 'GMD',
  'GNF', 'GTQ', 'GYD', 'HKD', 'HNL', 'HTG', 'HUF', 'IDR', 'ILS', 'INR',
  'IQD', 'IRR', 'ISK', 'JMD', 'JOD', 'JPY', 'KES', 'KGS', 'KHR', 'KMF',
  'KPW', 'KRW', 'KWD', 'KYD', 'KZT', 'LAK', 'LBP', 'LKR', 'LRD', 'LSL',
  'LYD', 'MAD', 'MDL', 'MGA', 'MKD', 'MMK', 'MNT', 'MOP', 'MRU', 'MUR',
  'MVR', 'MWK', 'MXN', 'MYR', 'MZN', 'NAD', 'NGN', 'NIO', 'NOK', 'NPR',
  'NZD', 'OMR', 'PAB', 'PEN', 'PGK', 'PHP', 'PKR', 'PLN', 'PYG', 'QAR',
  'RMB', 'RON', 'RSD', 'RUB', 'RWF', 'SAR', 'SBD', 'SCR', 'SDG', 'SEK',
  'SGD', 'SHP', 'SLE', 'SOS', 'SRD', 'SSP', 'STN', 'SYP', 'SZL', 'THB',
  'TJS', 'TMT', 'TND', 'TOP', 'TRY', 'TTD', 'TWD', 'TZS', 'UAH', 'UGX',
  'USD', 'UYU', 'UZS', 'VES', 'VUV', 'WST', 'XAF', 'XCD', 'XCG', 'XOF',
  'XPF', 'YER', 'ZAR', 'ZMW', 'ZWL',
]);

// ISO 4217 codes that collide with common lowercase English/Vietnamese words (e.g. "all", "try", "top", "cup", "pen").
// Uppercase ("ALL", "TRY") still matches as a currency code; lowercase/mixed-case only matches unambiguous ISO codes ("xof", "xaf").
const AMBIGUOUS_LOWERCASE_ISO_WORDS = new Set([
  'ALL', 'BAM', 'BOB', 'CUP', 'DOP', 'ERN', 'GEL', 'MAD',
  'MOP', 'PEN', 'RON', 'SOS', 'TOP', 'TRY', 'YER',
]);

function isForeignIsoCode(rawToken: string): boolean {
  const upper = rawToken.toUpperCase();
  if (!FOREIGN_ISO_CURRENCIES.has(upper)) return false;
  if (rawToken === upper) return true;
  return !AMBIGUOUS_LOWERCASE_ISO_WORDS.has(upper);
}
// Diacritic-preserved words that form non-currency Vietnamese compounds with "đồng" (e.g. "đồng ý", "đồng thời", "đồng bộ", "đồng khí")
// so common following words like "khi" ("50.000.000 đồng khi nghiệm thu"), "thanh", "tạm", "chỉ" never drop real amounts.
const DONG_COMPOUND_WORDS_NFC = new Set([
  'ý', 'thời', 'bộ', 'hành', 'tình', 'nhất', 'thuận', 'nghiệp',
  'loạt', 'minh', 'đều', 'phục', 'hồ', 'cảm', 'tâm', 'lòng',
  'chí', 'khí', 'nghĩa', 'đẳng', 'loại', 'hạng',
]);
// Unambiguous ASCII-only fallback when the text writes unaccented "dong".
const DONG_COMPOUND_WORDS_ASCII = new Set([
  'y', 'thoi', 'bo', 'hanh', 'nhat', 'thuan', 'nghiep', 'loat', 'minh', 'phuc', 'nghia',
]);

// Words that form non-currency Vietnamese compounds with "bảng" (e.g. "bảng giá", "bảng báo giá").
const BANG_NON_CURRENCY_WORDS = new Set([
  'gia', 'bao', 'tinh', 'ke', 'luong', 'tong', 'chi', 'doi',
  'can', 'tin', 'bieu', 'diem', 'mau', 'hieu', 'ten', 'phong',
  'chu', 'so',
]);

// Allowlisted deadline/connector words that may follow a spaced single-digit tenth shorthand ("1 tỷ 2 trước 30/12", "1 tỷ 2 sau khi nghiệm thu").
// Fail-closed: any other following word that is not a count noun ("bên", "ngày", "đợt", "lần", "tháng") rejects the candidate rather than truncating.
const SHORTHAND_ALLOWED_AFTER_DIGIT = new Set([
  'truoc', 'sau', 'vao', 'han', 'den', 'toi', 'cho', 'de', 'trong',
  'khi', 'theo', 'by', 'before', 'after', 'on', 'due', 'until', 'for',
]);

// Count nouns that legitimately follow a standalone count after a scaled amount
// (e.g. "50 triệu 2 bên thống nhất", "50 triệu 2 ngày nữa", "50 triệu 2 đợt") so the preceding amount stays intact.
const COUNT_NOUN_AFTER_NUMBER = new Set([
  'ben', 'ngay', 'dot', 'lan', 'thang', 'tuan', 'nam', 'quy',
  'nguoi', 'goi', 'hang', 'muc', 'phan', 'buoi', 'cuoc', 'hop',
  'sides', 'parties', 'days', 'months', 'weeks', 'years', 'installments', 'times',
]);

// Unresolved Vietnamese spelled-out number tails after a scale unit (e.g. "1 tỷ hai trăm triệu", "1 triệu năm trăm").
const VI_NUMBER_WORD_TAIL_RE =
  /^\s+(?:(?:m[oộ]t|hai|ba|b[oố]n|t[uư]|n[aă]m|l[aă]m|s[aá]u|b[aả]y|t[aá]m|ch[ií]n|m[uư][oờ]i)\s+(?:tr[aă]m|ch[uụ]c|m[uư][oơ]i|tri[eệ]u|ngh[iì]n|ng[aà]n)|(?:l[eẻ]|linh)\s+(?:m[oộ]t|hai|ba|b[oố]n|n[aă]m|s[aá]u|b[aả]y|t[aá]m|ch[ií]n|\d))(?![a-zA-Z\u00C0-\u024F\u1E00-\u1EFF])/iu;

const TENTH_MULTIPLIER = money('0.1');

function currencyCodeFromToken(rawCurrency: string | undefined): string | null {
  if (!rawCurrency) return null;
  const trimmed = rawCurrency.trim();
  if (trimmed === '₫' || trimmed === 'đ' || trimmed === 'Đ') return 'VND';
  if (trimmed === '$') return 'USD';
  if (trimmed === '€') return 'EUR';
  if (trimmed === '£') return 'GBP';
  if (trimmed === '¥') return 'JPY';
  if (trimmed === '₩') return 'KRW';
  if (trimmed === '฿') return 'THB';
  if (trimmed === '₹') return 'INR';
  if (trimmed === '₽') return 'RUB';
  const norm = normalizeAsciiCorpus(trimmed);
  if (norm === 'vnd' || norm === 'dong' || norm === 'd') return 'VND';
  if (norm === 'usd' || norm === 'us$' || norm === 'do' || norm === 'do la' || norm === 'dola' || norm === 'dollar' || norm === 'dollars') return 'USD';
  if (norm === 'eur' || norm === 'euro' || norm === 'euros') return 'EUR';
  if (norm === 'sgd' || norm === 's$') return 'SGD';
  if (norm === 'hkd' || norm === 'hk$') return 'HKD';
  if (norm === 'nzd' || norm === 'nz$') return 'NZD';
  if (norm === 'twd' || norm === 'nt$' || norm === 'tw$') return 'TWD';
  if (norm === 'cad' || norm === 'c$' || norm === 'ca$') return 'CAD';
  if (norm === 'jpy' || norm === 'yen') return 'JPY';
  if (norm === 'gbp' || norm === 'pound' || norm === 'pounds' || norm === 'bang anh' || norm === 'bang') return 'GBP';
  if (norm === 'aud' || norm === 'a$') return 'AUD';
  if (norm === 'cny' || norm === 'rmb' || norm === 'nhan dan te' || norm === 'te') return 'CNY';
  if (norm === 'krw' || norm === 'won') return 'KRW';
  if (norm === 'thb' || norm === 'baht') return 'THB';
  const upper = trimmed.toUpperCase();
  if (FOREIGN_ISO_CURRENCIES.has(upper)) return upper;
  return null;
}

const NUMBER_CORE = '(?:[1-9]\\d{0,2}(?:\\.\\d{3})+(?:,\\d{1,4})?|[1-9]\\d{0,2}(?:,\\d{3})+(?:\\.\\d{1,4})?|[1-9]\\d{0,2}(?:\\s\\d{3})+(?:[.,]\\d{1,4})?|\\d+(?:[.,]\\d{1,4})?)';
const SCALE_UNIT_SRC = '(?:t[yỷỉi]|tri[eệ]u|ngh[iì]n|ng[aà]n|billion|million|bn|tr|k)';
const SHARED_ISO_CURRENCY_SRC =
  'usd|eur|sgd|jpy|gbp|aud|cny|rmb|krw|thb|cad|chf|hkd|twd|myr|idr|php|nzd|inr|sek|nok|dkk|aed|sar|rub|brl|pln|mxn|zar|try|kwd|qar|czk|huf|ils|clp|cop|pen|ars|lak|khr|mmk|bnd';
const SHARED_SYMBOL_CURRENCY_SRC = 'us\\$|hk\\$|nz\\$|nt\\$|tw\\$|ca\\$|s\\$|a\\$|c\\$|₫|đ|\\$|€|£|¥|₩|฿|₹|₽';
const SUFFIX_CURRENCY_SRC =
  `(?:vn[dđ]|đ[oồ]ng|dong|nhân\\s+dân\\s+tệ|nhan\\s+dan\\s+te|tệ|bảng\\s+anh|bang\\s+anh|bảng|euros?|y[eê]n|pounds?|won|baht|dollars?|đô\\s*la|do\\s*la|đô|${SHARED_ISO_CURRENCY_SRC}|${SHARED_SYMBOL_CURRENCY_SRC})`;
const PREFIX_CURRENCY_SRC = `(?:vn[dđ]|${SHARED_ISO_CURRENCY_SRC}|${SHARED_SYMBOL_CURRENCY_SRC})`;
const PRECEDING_UNKNOWN_ISO_RE = /(?:^|[\s(,;:-])([a-zA-Z]{3})\s*$/u;
const PRECEDING_CURRENCY_SYM_RE = /([A-Z]{0,2}[$€£¥₩฿₹₽])\s*$/u;
const NOT_LETTER_AFTER = '(?![a-zA-Z\\u00C0-\\u024F\\u1E00-\\u1EFF])';
const NOT_NUM_CONT_AFTER = '(?!\\d|[.,]\\d|\\/(?=\\d))';

// Matches either:
// 1. Prefix currency + number + optional scale unit (e.g. "$500", "USD 1,250.50", "$1.5 million.")
// 2. Number + scale unit + optional suffix currency (e.g. "50 triệu.", "1,5 tỷ", "2tr5", "1tỷ200tr", "1,5 triệu USD.", "50 nghìn tệ", "2 triệu bảng Anh")
// 3. Number + suffix currency (e.g. "25.000.000 đ,", "15,000,000 VND.", "500 USD.")
// Uses `(?!\\d|[.,]\\d|\\/(?=\\d))` instead of rejecting trailing sentence punctuation `.` / `,` / `/thang`,
// preventing regex backtracking from silently dropping scale units or foreign currency tags.
const MONEY_EXPRESSION_RE = new RegExp(
  `(?<![0-9a-zA-Z.,+\\-−/])(?:(?<prefixCur>${PREFIX_CURRENCY_SRC})\\s*(?<prefixNum>${NUMBER_CORE})${NOT_NUM_CONT_AFTER}(?:\\s*(?<prefixScale>${SCALE_UNIT_SRC})${NOT_LETTER_AFTER})?|(?<suffixNum>${NUMBER_CORE})${NOT_NUM_CONT_AFTER}(?:\\s*(?<scale>${SCALE_UNIT_SRC})${NOT_LETTER_AFTER}(?:\\s*(?<scaleCur>${SUFFIX_CURRENCY_SRC})${NOT_LETTER_AFTER})?|\\s*(?<suffixCur>${SUFFIX_CURRENCY_SRC})${NOT_LETTER_AFTER}))`,
  'giu',
);

// Allows both spaced ("1 tỷ 200 triệu") and zero-space ("1tỷ200tr") compound segments.
const COMPOUND_SEGMENT_RE = new RegExp(
  `^\\s*(?<segNum>${NUMBER_CORE})${NOT_NUM_CONT_AFTER}\\s*(?<segScale>${SCALE_UNIT_SRC})${NOT_LETTER_AFTER}`,
  'iu',
);
const COMPOUND_HALF_RE = /^\s+(?:rư[ỡở]i|ruoi)(?![a-zA-Z\u00C0-\u024F\u1E00-\u1EFF])/iu;
const TRAILING_CURRENCY_RE = new RegExp(`^\\s*(?<cur>${SUFFIX_CURRENCY_SRC})${NOT_LETTER_AFTER}`, 'iu');
const TRAILING_UNKNOWN_ISO_RE = /^\s+([a-zA-Z]{3})(?![a-zA-Z\u00C0-\u024F\u1E00-\u1EFF])/u;
const TRAILING_SPACE_THOUSANDS_RE = /^\s+\d{3}(?!\d)/;
const NEXT_WORD_RE = /^\s+([a-zA-Z\u00C0-\u024F\u1E00-\u1EFF]+)/u;

// Ordinal/date/label nouns whose immediately following number (e.g. "đợt 1 500 triệu", "ngày 15 200 triệu")
// must never be merged into a space-grouped thousands number ("1 500" or "15 200").
const ORDINAL_PREFIX_RE =
  /(?:^|[\s(,;:-])(?:dot|lan|ky|giai\s+doan|ngay|mung|hom|tuan|thang|quy|nam|so|phan|muc|goi|installment|stage|phase|tranche|day|week|month|quarter|year|part)$/;

// Single `\d{1,3},\d{3}` before a Vietnamese scale unit ("1,250 triệu") is ambiguous between VI decimal (1.25) and EN thousands (1,250).
const AMBIGUOUS_COMMA_THOUSANDS_RE = /^[1-9]\d{0,2},\d{3}$/;
const VI_SCALE_UNITS = new Set(['ty', 'ti', 'trieu', 'tr', 'nghin', 'ngan']);

interface IndexedMoneyAmount extends ParsedMeetingMoneyAmount {
  index: number;
  endIndex: number;
}

function isGroupedThousandsToken(rawNum: string): boolean {
  const s = rawNum.trim();
  return VI_THOUSANDS_RE.test(s) || EN_THOUSANDS_RE.test(s) || SPACE_THOUSANDS_RE.test(s);
}

function isFalsePositiveCurrencyCompound(
  rawCur: string | undefined,
  restAfterCur: string,
  rawNum?: string,
): boolean {
  if (!rawCur) return false;
  // A grouped thousands number (e.g. "50.000.000 đồng khi nghiệm thu") is always a real currency amount, never a word compound.
  if (rawNum && isGroupedThousandsToken(rawNum)) return false;
  const normCur = normalizeAsciiCorpus(rawCur);
  if (normCur !== 'dong' && normCur !== 'bang') return false;
  const nextWord = NEXT_WORD_RE.exec(restAfterCur);
  if (!nextWord?.[1]) return false;
  if (normCur === 'dong') {
    const nfcNext = nextWord[1].toLowerCase().normalize('NFC');
    if (DONG_COMPOUND_WORDS_NFC.has(nfcNext)) return true;
    const isUnaccentedDong = rawCur.trim().toLowerCase().normalize('NFC') === 'dong';
    if (isUnaccentedDong && DONG_COMPOUND_WORDS_ASCII.has(normalizeAsciiCorpus(nextWord[1]))) return true;
    return false;
  }
  return BANG_NON_CURRENCY_WORDS.has(normalizeAsciiCorpus(nextWord[1]));
}

function collectMeetingMoneyAmounts(rawText: string): IndexedMoneyAmount[] {
  const text = sanitizeBridgeText(rawText);
  if (!text) return [];

  const found: IndexedMoneyAmount[] = [];
  MONEY_EXPRESSION_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MONEY_EXPRESSION_RE.exec(text)) !== null) {
    const idx = match.index;
    const endIdx = idx + match[0].length;
    // Reject negative expressions ("-25.000.000 đ", "- 500 USD", "âm 50 triệu") or malformed tokens ("1e6 VND", "25..000 đ").
    const beforeWindow = text.slice(Math.max(0, idx - 10), idx);
    if (/(?:[-−]\s*|(?<![\p{L}\p{N}_])(?:am|âm)\s+|[\deE][.,]+)$/iu.test(beforeWindow)) {
      continue;
    }

    const groups = match.groups ?? {};
    const rawNum = groups.prefixNum ?? groups.suffixNum;
    const rawScale = groups.prefixScale ?? groups.scale;
    let rawCur = groups.prefixCur ?? groups.scaleCur ?? groups.suffixCur;

    if (!rawNum) continue;

    // Never merge an ordinal number after "đợt/lần/kỳ/giai đoạn/tháng/quý/installment/stage" into a space-grouped amount
    // (e.g. "đợt 1 500 triệu" must parse as 500,000,000 rather than 1,500,000,000).
    if (!groups.prefixCur && /\s/.test(rawNum)) {
      const beforeOrdinal = normalizeAsciiCorpus(text.slice(Math.max(0, idx - 24), idx));
      if (ORDINAL_PREFIX_RE.test(beforeOrdinal)) {
        const firstSpace = rawNum.search(/\s/);
        if (firstSpace > 0) {
          MONEY_EXPRESSION_RE.lastIndex = idx + firstSpace;
          continue;
        }
      }
    }

    // Reject ambiguous single-comma 3-digit numbers before Vietnamese scale units (e.g. "1,250 triệu")
    // rather than risking a 1000x overstatement if the comma was meant as a Vietnamese decimal separator.
    if (rawScale && VI_SCALE_UNITS.has(normalizeAsciiCorpus(rawScale)) && AMBIGUOUS_COMMA_THOUSANDS_RE.test(rawNum)) {
      continue;
    }

    const base = parseCanonicalDecimalToken(rawNum);
    if (!base) continue;

    const multiplier = multiplierForScaleUnit(rawScale);
    if (!multiplier) continue;

    let cursor = endIdx;
    let rest = text.slice(cursor);

    // Reject false-positive currency words like "đồng ý" ("Khách đợt 1 đồng ý...") or "bảng giá" ("500 bảng giá").
    if (isFalsePositiveCurrencyCompound(rawCur, rest, rawNum)) {
      if (rawScale) {
        // Scaled amount like "50 triệu đồng ý..." -> drop bogus suffix currency, keep scaled amount? No, rarely written; drop only currency if scale exists.
        rawCur = undefined;
      } else {
        continue;
      }
    }

    // Guard against truncated space-grouped numbers when followed by another 3-digit group (e.g. "VND 25 000 000").
    if (!rawScale && !groups.suffixCur && TRAILING_SPACE_THOUSANDS_RE.test(rest)) {
      continue;
    }

    let total = base.times(multiplier);
    let lastMultiplier = multiplier;
    let unresolvableScaleTail = false;

    // Handle Vietnamese compound scales and shorthand when a scale unit was matched:
    // - "1 tỷ rưỡi" -> 1,500,000,000
    // - "1 tỷ 200 triệu" / "1tỷ200tr" / "1 triệu 500 nghìn" -> exact Decimal sum
    // - "2tr5" / "1tỷ2" / "1 tỷ 2" -> base + 0.d * scale
    // - Unresolvable trailing digits after a scale (e.g. "2tr50", "1,5tr2") -> reject candidate, never truncate!
    if (rawScale && !groups.scaleCur) {
      let consumedCompound = false;
      const halfMatch = COMPOUND_HALF_RE.exec(rest);
      if (halfMatch && base.isInteger()) {
        total = total.plus(HALF_MULTIPLIER.times(lastMultiplier));
        cursor += halfMatch[0].length;
        rest = text.slice(cursor);
        consumedCompound = true;
      } else {
        while (true) {
          const segMatch = COMPOUND_SEGMENT_RE.exec(rest);
          if (!segMatch?.groups?.segNum || !segMatch.groups.segScale) break;
          const segBase = parseCanonicalDecimalToken(segMatch.groups.segNum);
          const segMult = multiplierForScaleUnit(segMatch.groups.segScale);
          if (!segBase || !segMult || !segMult.lt(lastMultiplier)) break;
          total = total.plus(segBase.times(segMult));
          lastMultiplier = segMult;
          cursor += segMatch[0].length;
          rest = text.slice(cursor);
          consumedCompound = true;
        }
      }

      if (!consumedCompound) {
        if (/^\d/.test(rest)) {
          // Unspaced digits directly after a scale unit (e.g. "2tr5", "1tỷ2", or invalid "2tr50").
          const singleUnspaced = /^(\d)(?!\d|[.,]\d|\/)/.exec(rest);
          const afterSingle = singleUnspaced ? rest.slice(1) : '';
          const invalidLetterTail =
            singleUnspaced !== null &&
            /^[a-zA-Z\u00C0-\u024F\u1E00-\u1EFF]/u.test(afterSingle) &&
            !TRAILING_CURRENCY_RE.test(afterSingle);
          if (base.isInteger() && singleUnspaced && !invalidLetterTail) {
            total = total.plus(money(singleUnspaced[1]).times(TENTH_MULTIPLIER).times(lastMultiplier));
            cursor += 1;
            rest = text.slice(cursor);
            consumedCompound = true;
          } else {
            // Skip past the unresolvable trailing digits so we never emit a truncated partial amount.
            const skipDigits = /^\d+(?:[.,]\d+)?/.exec(rest);
            if (skipDigits) {
              cursor += skipDigits[0].length;
            }
            unresolvableScaleTail = true;
          }
        } else {
          // Fail-closed spaced single digit after an integer scale (e.g. "1 tỷ 2", "1 tỷ 2 trước 30/12", "1 tỷ 2 đồng").
          // Only accepted before end-of-text, punctuation, currency token, or an allowlisted deadline word so phrases like
          // "50 triệu 2 bên thống nhất" or "50 triệu 2 ngày nữa" stay 50,000,000 rather than becoming 50,200,000.
          const isAllowedShorthandFollower = (afterText: string): boolean => {
            if (/^\s*$/.test(afterText)) return true;
            if (/^\s*[,.;:)\]/]/.test(afterText)) return true;
            const curMatch = TRAILING_CURRENCY_RE.exec(afterText);
            if (curMatch?.groups?.cur) {
              const afterCur = afterText.slice(curMatch[0].length);
              if (!isFalsePositiveCurrencyCompound(curMatch.groups.cur, afterCur)) return true;
            }
            const isoMatch = TRAILING_UNKNOWN_ISO_RE.exec(afterText);
            if (isoMatch?.[1] && isForeignIsoCode(isoMatch[1])) return true;
            const nextWord = NEXT_WORD_RE.exec(afterText);
            return Boolean(nextWord?.[1] && SHORTHAND_ALLOWED_AFTER_DIGIT.has(normalizeAsciiCorpus(nextWord[1])));
          };

          const isCountNounFollower = (afterText: string): boolean => {
            const nextWord = NEXT_WORD_RE.exec(afterText);
            return Boolean(nextWord?.[1] && COUNT_NOUN_AFTER_NUMBER.has(normalizeAsciiCorpus(nextWord[1])));
          };

          const spacedSingle = /^\s+(\d)(?!\d|[.,]\d|\/|:|%|h\b)/i.exec(rest);
          if (spacedSingle) {
            const afterDigit = rest.slice(spacedSingle[0].length);
            if (base.isInteger() && isAllowedShorthandFollower(afterDigit)) {
              total = total.plus(money(spacedSingle[1]).times(TENTH_MULTIPLIER).times(lastMultiplier));
              cursor += spacedSingle[0].length;
              rest = text.slice(cursor);
              consumedCompound = true;
            } else if (!isCountNounFollower(afterDigit)) {
              // Reject unresolved spaced single-digit tails (e.g. "1 tỷ 2 trăm triệu", "1,5 tỷ 2") instead of truncating.
              cursor += spacedSingle[0].length;
              unresolvableScaleTail = true;
            }
          } else {
            // Reject unresolved spaced 2-3 digit tails (e.g. "1 tỷ 250 sau khi nghiệm thu", "1 tỷ 250")
            // unless followed by a count noun ("50 triệu 15 ngày nữa"), so we never emit a truncated amount.
            const spacedAmbiguous = /^\s+(\d{2,3})(?!\d|[.,]\d|\/|-|:|%)/.exec(rest);
            if (spacedAmbiguous) {
              const afterNum = rest.slice(spacedAmbiguous[0].length);
              if (!isCountNounFollower(afterNum)) {
                cursor += spacedAmbiguous[0].length;
                unresolvableScaleTail = true;
              }
            } else {
              // Reject unresolved spelled-out Vietnamese number tails (e.g. "1 tỷ hai trăm triệu") instead of truncating.
              const wordTail = VI_NUMBER_WORD_TAIL_RE.exec(rest);
              if (wordTail) {
                cursor += wordTail[0].length;
                unresolvableScaleTail = true;
              }
            }
          }
        }
      }

      if (unresolvableScaleTail) {
        MONEY_EXPRESSION_RE.lastIndex = Math.max(MONEY_EXPRESSION_RE.lastIndex, cursor);
        continue;
      }

      if (consumedCompound && !rawCur) {
        const trailingCur = TRAILING_CURRENCY_RE.exec(rest);
        if (trailingCur?.groups?.cur) {
          const afterCur = rest.slice(trailingCur[0].length);
          if (!isFalsePositiveCurrencyCompound(trailingCur.groups.cur, afterCur)) {
            rawCur = trailingCur.groups.cur;
            cursor += trailingCur[0].length;
            rest = text.slice(cursor);
          }
        }
      }
    }

    // Check for any preceding ISO 4217 code or currency symbol before a scaled amount (e.g. "XOF 5 million", "xof 5 million", "R$5 million")
    // so unrecognized foreign prefixes never default to VND.
    if (!rawCur && rawScale) {
      const prefixSlice = text.slice(Math.max(0, idx - 12), idx);
      const prevIso = PRECEDING_UNKNOWN_ISO_RE.exec(prefixSlice);
      if (prevIso?.[1] && isForeignIsoCode(prevIso[1])) {
        rawCur = prevIso[1].toUpperCase();
      } else {
        const prevSym = PRECEDING_CURRENCY_SYM_RE.exec(prefixSlice);
        if (prevSym?.[1]) {
          rawCur = prevSym[1];
        }
      }
    }

    // Check for any trailing currency token or ISO 4217 code so foreign amounts never default to VND,
    // while Vietnamese bank codes like VCB/ACB/TCB remain VND.
    if (!rawCur) {
      const trailingCur = TRAILING_CURRENCY_RE.exec(rest);
      if (trailingCur?.groups?.cur) {
        const afterCur = rest.slice(trailingCur[0].length);
        if (!isFalsePositiveCurrencyCompound(trailingCur.groups.cur, afterCur)) {
          rawCur = trailingCur.groups.cur;
          cursor += trailingCur[0].length;
          rest = text.slice(cursor);
        }
      } else {
        const unknownIso = TRAILING_UNKNOWN_ISO_RE.exec(rest);
        if (unknownIso?.[1] && isForeignIsoCode(unknownIso[1])) {
          rawCur = unknownIso[1].toUpperCase();
          cursor += unknownIso[0].length;
          rest = text.slice(cursor);
        }
      }
    }

    MONEY_EXPRESSION_RE.lastIndex = Math.max(MONEY_EXPRESSION_RE.lastIndex, cursor);

    if (!total.isFinite() || total.lte(ZERO_MONEY) || total.gt(MAX_PROMISE_MONEY)) {
      continue;
    }

    const currency = rawCur ? (currencyCodeFromToken(rawCur) ?? rawCur.trim().toUpperCase()) : 'VND';
    found.push({
      amount: toMoney(total),
      currency,
      isNonVnd: currency !== 'VND',
      index: idx,
      endIndex: cursor,
    });
  }
  return found;
}

/**
 * Parses the first valid money expression from VI/EN text using @ludy/l10n-vn Decimal arithmetic.
 * Supports compound Vietnamese amounts (`1 tỷ 200 triệu`, `1tỷ200tr`, `2tr5`, `1 tỷ 2`, `1 tỷ rưỡi`),
 * rejects <= 0, non-finite, malformed, negative (`-`, `âm`), unresolvable shorthand tails, or > 999,999,999,999 amounts,
 * excludes non-currency compounds (`đồng ý`, `bảng giá`), and preserves foreign currency tags (including unknown ISO codes)
 * so non-VND amounts never bypass the currency guard.
 */
export function parseMeetingMoneyAmount(rawText: string): ParsedMeetingMoneyAmount | null {
  const first = collectMeetingMoneyAmounts(rawText)[0];
  if (!first) return null;
  return {
    amount: first.amount,
    currency: first.currency,
    isNonVnd: first.isNonVnd,
  };
}

// --- Real-calendar-validated due date extraction ---

const ISO_DATE_IN_TEXT_RE = /(?<!\d)(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)/g;
const DMY_DATE_IN_TEXT_RE = /(?<!\d)(\d{1,2})([/.-])(\d{1,2})\2(\d{4})(?!\d)/g;
const VI_NAMED_DATE_RE = /ng[aà]y\s+(\d{1,2})\s+th[aá]ng\s+(\d{1,2})(?:\s+n[aă]m\s+(\d{4}))?/giu;
const DEADLINE_CUE_PREFIX = '(?<![\\p{L}\\p{N}_])(?:tr[uư][oớ]c(?:\\s+ng[aà]y)?|h[aạ]n(?:\\s+ch[oó]t|\\s+cu[oố]i)?(?:\\s+ng[aà]y)?|[đd][eế]n(?:\\s+ng[aà]y)?|t[oớ]i(?:\\s+ng[aà]y)?|by|before|due(?:\\s+on|\\s+by)?|until)\\s+';
const DEADLINE_FULL_OR_DM_RE = new RegExp(
  `${DEADLINE_CUE_PREFIX}(?:(?<isoY>\\d{4})-(?<isoM>\\d{1,2})-(?<isoD>\\d{1,2})(?!\\d)|(?<dmyD>\\d{1,2})(?<sep>[/.-])(?<dmyM>\\d{1,2})\\k<sep>(?<dmyY>\\d{4})(?!\\d)|ng[aà]y\\s+(?<viD>\\d{1,2})\\s+th[aá]ng\\s+(?<viM>\\d{1,2})(?:\\s+n[aă]m\\s+(?<viY>\\d{4}))?|(?<dmD>\\d{1,2})\\/(?<dmM>\\d{1,2})(?![\\d/%]|[.-]\\d))`,
  'giu',
);
const CUED_DM_DATE_IN_TEXT_RE =
  /(?:(?<![\p{L}\p{N}_])(?:ng[aà]y|tr[uư][oớ]c|v[aà]o|h[aạ]n|[đd][eế]n|t[oớ]i|by|before|on|due|until)\s+)(?<day>\d{1,2})\/(?<month>\d{1,2})(?![\d/%]|[.-]\d)/giu;

function resolveYearForDayMonth(day: number, month: number, referenceDay: string): string | null {
  const ref = validateIsoCalendarDay(referenceDay);
  if (!ref) return null;
  const refYear = Number(ref.slice(0, 4));
  const refMonth = Number(ref.slice(5, 7));
  const candidateSameYear = formatValidCalendarDay(refYear, month, day);
  if (candidateSameYear !== null && candidateSameYear >= ref) {
    return candidateSameYear;
  }
  // If the month/day already passed in referenceYear, roll to next year only if valid in that year.
  if (candidateSameYear !== null && candidateSameYear < ref) {
    return formatValidCalendarDay(refYear + 1, month, day);
  }
  // If 29/02 is requested after February in a non-leap year (e.g. Dec 2027 -> 2028-02-29), resolve to the upcoming leap year.
  if (month === 2 && day === 29 && refMonth >= 3) {
    return formatValidCalendarDay(refYear + 1, month, day);
  }
  // Otherwise never silently coerce an impossible calendar date (e.g. 29/02 in Jan of a non-leap year, or 31/02).
  return null;
}

const FRACTION_AFTER_DM_RE =
  /^\s*(?:gia tri|hop dong|tong(?:\s+(?:gia tri|hop dong|don hang))?|don hang|of(?:\s+the)?|total|contract)\b/;
const PREPAYMENT_VERB_BEFORE_TRUOC_RE =
  /\b(?:tra|thanh toan|dat coc|tam ung|dong|nop|chuyen|coc)\s*$/;
const COMMON_PREPAYMENT_FRACTIONS = new Set(['1/2', '1/3', '2/3', '1/4', '3/4']);
// Diacritic-preserved Vietnamese "ký" (signed) so "định kỳ 30/12/2026" (periodic) is never dropped as a signing date.
const SIGNING_DATE_PREFIX_VI_RE = /(?<![\p{L}\p{N}_])(?:đã\s+)?ký(?:\s+ngày)?\s*$/iu;
const SIGNING_DATE_PREFIX_EN_RE = /\b(?:signed(?:\s+on)?|dated)\s*$/;

function isFractionNotDayMonthDate(
  text: string,
  matchIndex: number,
  matchEnd: number,
  matchedText: string,
  day: number,
  month: number,
): boolean {
  const before = normalizeAsciiCorpus(text.slice(Math.max(0, matchIndex - 24), matchIndex));
  if (/\b(?:dot|lan|phan|ty le|giai doan|ky)$/.test(before)) return true;

  // Real dd/mm dates where day >= month (e.g. "30/12", "05/01") are never proper prepayment fractions.
  if (day >= month) return false;

  const after = normalizeAsciiCorpus(text.slice(matchEnd, Math.min(text.length, matchEnd + 36)));
  if (FRACTION_AFTER_DM_RE.test(after)) return true;

  // In "trả trước 1/3", "thanh toán trước 1/2", "đặt cọc trước 1/4" (without "ngày"),
  // "trước" is part of the prepayment verb ("prepay 1/3"), not a deadline preposition ("before March 1").
  const normMatch = normalizeAsciiCorpus(matchedText);
  if (
    /^truoc\s+\d+\/\d+$/.test(normMatch) &&
    PREPAYMENT_VERB_BEFORE_TRUOC_RE.test(before) &&
    COMMON_PREPAYMENT_FRACTIONS.has(`${day}/${month}`)
  ) {
    return true;
  }
  return false;
}

function hasUnparsedDeadlineCueInClause(clause: string): boolean {
  DEADLINE_FULL_OR_DM_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = DEADLINE_FULL_OR_DM_RE.exec(clause)) !== null) {
    const g = m.groups ?? {};
    if (g.dmD && g.dmM) {
      const day = Number(g.dmD);
      const month = Number(g.dmM);
      if (isFractionNotDayMonthDate(clause, m.index, m.index + m[0].length, m[0], day, month)) {
        continue;
      }
    }
    return true;
  }
  return false;
}

function isSigningDatePrefix(text: string, matchIndex: number): boolean {
  const rawBefore = text.slice(Math.max(0, matchIndex - 24), matchIndex);
  if (SIGNING_DATE_PREFIX_VI_RE.test(rawBefore)) return true;
  return SIGNING_DATE_PREFIX_EN_RE.test(normalizeAsciiCorpus(rawBefore));
}

function extractDeadlineCuedDueDate(text: string, referenceDay: string): string | null {
  DEADLINE_FULL_OR_DM_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = DEADLINE_FULL_OR_DM_RE.exec(text)) !== null) {
    const g = m.groups ?? {};
    if (g.isoY && g.isoM && g.isoD) {
      const valid = formatValidCalendarDay(Number(g.isoY), Number(g.isoM), Number(g.isoD));
      if (valid) return valid;
    } else if (g.dmyD && g.dmyM && g.dmyY) {
      const valid = formatValidCalendarDay(Number(g.dmyY), Number(g.dmyM), Number(g.dmyD));
      if (valid) return valid;
    } else if (g.viD && g.viM) {
      const valid = g.viY
        ? formatValidCalendarDay(Number(g.viY), Number(g.viM), Number(g.viD))
        : resolveYearForDayMonth(Number(g.viD), Number(g.viM), referenceDay);
      if (valid) return valid;
    } else if (g.dmD && g.dmM) {
      const day = Number(g.dmD);
      const month = Number(g.dmM);
      if (isFractionNotDayMonthDate(text, m.index, m.index + m[0].length, m[0], day, month)) {
        continue;
      }
      const resolved = resolveYearForDayMonth(day, month, referenceDay);
      if (resolved) return resolved;
    }
  }
  return null;
}

function extractExplicitFullDueDate(text: string, referenceDay: string): string | null {
  ISO_DATE_IN_TEXT_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ISO_DATE_IN_TEXT_RE.exec(text)) !== null) {
    if (isSigningDatePrefix(text, m.index)) continue;
    const valid = formatValidCalendarDay(Number(m[1]), Number(m[2]), Number(m[3]));
    if (valid) return valid;
  }

  DMY_DATE_IN_TEXT_RE.lastIndex = 0;
  while ((m = DMY_DATE_IN_TEXT_RE.exec(text)) !== null) {
    if (isSigningDatePrefix(text, m.index)) continue;
    const valid = formatValidCalendarDay(Number(m[4]), Number(m[3]), Number(m[1]));
    if (valid) return valid;
  }

  VI_NAMED_DATE_RE.lastIndex = 0;
  while ((m = VI_NAMED_DATE_RE.exec(text)) !== null) {
    if (isSigningDatePrefix(text, m.index)) continue;
    const day = Number(m[1]);
    const month = Number(m[2]);
    if (m[3]) {
      const valid = formatValidCalendarDay(Number(m[3]), month, day);
      if (valid) return valid;
    } else {
      const resolved = resolveYearForDayMonth(day, month, referenceDay);
      if (resolved) return resolved;
    }
  }

  return null;
}

function extractCuedDayMonthDueDate(text: string, referenceDay: string): string | null {
  CUED_DM_DATE_IN_TEXT_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CUED_DM_DATE_IN_TEXT_RE.exec(text)) !== null) {
    if (isSigningDatePrefix(text, m.index)) continue;
    const day = Number(m.groups?.day);
    const month = Number(m.groups?.month);
    if (isFractionNotDayMonthDate(text, m.index, m.index + m[0].length, m[0], day, month)) {
      continue;
    }
    const resolved = resolveYearForDayMonth(day, month, referenceDay);
    if (resolved) return resolved;
  }
  return null;
}

/**
 * Extracts a real-calendar-validated due date (YYYY-MM-DD) from VI/EN payment promise text.
 * Prefers deadline-cued dates (`trước`, `hạn`, `by`, `before`, `due`), then explicit full dates,
 * then other date-cued `dd/mm` (rejecting installment fractions such as `đợt 1/3` or `đặt cọc 1/2`).
 */
export function extractPaymentDueDate(
  rawText: string,
  referenceDay: string = vietnamToday(),
): string | null {
  const text = sanitizeBridgeText(rawText);
  if (!text) return null;
  return (
    extractDeadlineCuedDueDate(text, referenceDay) ??
    extractExplicitFullDueDate(text, referenceDay) ??
    extractCuedDayMonthDueDate(text, referenceDay)
  );
}

// --- Payment Promise Commitment Detection with Clause-Level Negation, Completed-Payment & Internal-Reminder Guards ---

const NEGATION_EXCLUSION_PATTERNS: readonly RegExp[] = [
  /\b(?:khong|chua)(?:\s+(?!va\b|nhung\b|nen\b|do\s+do\b)[a-z0-9']+){0,4}\s+(?:thanh toan|chuyen khoan|dat coc|tam ung|tra tien|dong tien|chuyen\s+(?:tien|coc|\d)|tra\s+(?:tien|coc|\d))\b/,
  /\btu choi(?:\s+(?!va\b|nhung\b)[a-z0-9']+){0,4}\s+(?:thanh toan|chuyen khoan|dat coc|tam ung|tra tien|dong tien)\b/,
  /\bngung\s+(?:thanh toan|chuyen khoan)\b/,
  /\bhoan\s+thanh toan\s+vo thoi han\b/,
  /\bcannot\s+(?:pay(?:ing)?|transfer(?:ring)?|wire|wiring|remit(?:ting)?|deposit(?:ing)?)\b/,
  /\bcan't\s+(?:pay(?:ing)?|transfer(?:ring)?|wire|wiring|remit(?:ting)?|deposit(?:ing)?)\b/,
  /\bwill not\s+(?:pay(?:ing)?|transfer(?:ring)?|wire|wiring|remit(?:ting)?|deposit(?:ing)?)\b/,
  /\bwon't\s+(?:pay(?:ing)?|transfer(?:ring)?|wire|wiring|remit(?:ting)?|deposit(?:ing)?)\b/,
  /\b(?:(?:will|would|may|might|is|are|was|were)\s+)?not\s+(?:be\s+)?able\s+to\s+(?:pay(?:ing)?|transfer(?:ring)?|wire|wiring|remit(?:ting)?|deposit(?:ing)?)\b/,
  /\bwon't\s+be\s+able\s+to\s+(?:pay(?:ing)?|transfer(?:ring)?|wire|wiring|remit(?:ting)?|deposit(?:ing)?)\b/,
  /\bunable to\s+(?:pay(?:ing)?|transfer(?:ring)?|wire|wiring|remit(?:ting)?|deposit(?:ing)?)\b/,
  /\brefus(?:e|ed|es|ing)\s+to\s+(?:pay(?:ing)?|transfer(?:ring)?|wire|wiring|remit(?:ting)?|deposit(?:ing)?)\b/,
  /\bdeclin(?:e|ed|es|ing)\s+to\s+(?:pay(?:ing)?|transfer(?:ring)?|wire|wiring|remit(?:ting)?|deposit(?:ing)?)\b/,
  /\b(?:cannot|can't|will not|won't|did not|didn't|do not|don't|does not|doesn't|has not|hasn't|have not|haven't|never|unable to)\s+(?:yet\s+)?(?:commit(?:ted)?|agree[d]?|promise[d]?|want|plan|intend|need)\s+to\s+(?:pay(?:ing)?|transfer(?:ring)?|wire|wiring|remit(?:ting)?|deposit(?:ing)?)\b/,
  /\b(?:no|don't|doesn't)\s+need\s+(?:a\s+|to\s+)?(?:deposit|pay|payment)\b/,
  /\bnot\s+(?:yet\s+)?(?:paid|paying|going to pay)\b/,
  /\b(?:didn't|did not|haven't|have not)\s+pay\b/,
  /\bno\s+(?:payment|deposit|transfer)\b/,
];

// Checked against the diacritic-preserved clause so Vietnamese proper names like "Anh Huy" are never misread as "hủy" (cancel).
const DIACRITIC_CANCEL_PAYMENT_RE =
  /(?<![\p{L}\p{N}_])(?:hủy|huỷ)\s+(?:thanh\s+toán|chuyển\s+khoản|đặt\s+cọc|tạm\s+ứng|thanh\s+toan|chuyen\s+khoan|dat\s+coc|tam\s+ung)/iu;

const OUTGOING_PAYMENT_EXCLUSION_PATTERNS: readonly RegExp[] = [
  /\b(?:cho|toi|den)\s+(?:nha cung cap|ncc|doi tac cung cap|nhan vien|nha thau|ben thu ba|don vi van chuyen|dai ly)\b/,
  /\b(?:to|for)\s+(?:the\s+)?(?:supplier|vendor|contractor|employee|staff|landlord|subcontractor)\b/,
  /\b(?:ben em|ben minh|ben toi|cong ty minh|cong ty em|phia chung toi|chung toi|we)\s+(?:se\s+|cam ket\s+|hen\s+|will\s+|promise[ds]?\s+to\s+|need\s+to\s+|have\s+to\s+)?(?:thanh toan|chuyen khoan|dat coc|tam ung|tra tien|chi tra|pay|transfer|wire|remit)\b/,
  /\b(?:hoan tien|hoan coc|tra lai coc|refund)\b/,
];

const INTERNAL_REMINDER_EXCLUSION_PATTERNS: readonly RegExp[] = [
  /\bnhac(?:\s+nho)?(?:\s+\w+){0,4}\s+(?:thanh toan|chuyen khoan|dat coc|tam ung|tra tien)\b/,
  /\b(?:gui|goi|nhan)\s+(?:mail|email|tin nhan|dien|zalo)?\s*nhac\s+(?:khach\s+)?(?:thanh toan|no|thu no|chuyen khoan)\b/,
  /\b(?:nhac no|doi no|thu hoi cong no|kiem tra thanh toan|hoi khach thanh toan|theo doi thanh toan)\b/,
  /\bremind\s+(?:the\s+)?(?:customer|client|buyer|them)\s+to\s+(?:pay|transfer|wire|deposit)\b/,
  /\bsend\s+(?:a\s+)?payment\s+reminder\b/,
  /\bchase\s+(?:the\s+)?payment\b/,
  /\bfollow\s*up\s+on\s+payment\b/,
  /\bask\s+(?:the\s+)?(?:customer|client)\s+to\s+pay\b/,
];

const COMPLETED_PAYMENT_PATTERNS: readonly RegExp[] = [
  /\b(?:da|vua|moi)\s+(?:(?:hoan tat|hoan thanh|thuc hien|xong)\s+(?:viec\s+)?)?(?:nhan(?:\s+duoc)?\s+)?(?:thanh toan|chuyen khoan|dat coc|tam ung|dong tien|nop tien|tien\s+(?:coc|thanh toan|chuyen khoan))\b/,
  /\b(?:da|vua|moi)\s+duoc\s+(?:thanh toan|chuyen khoan|dat coc|tam ung)\b/,
  /\b(?:da|vua|moi)\s+(?:(?:hoan tat|hoan thanh|thuc hien|xong)\s+(?:viec\s+)?)?(?:chuyen\s+(?:khoan|tien|coc|\d)|nhan\s+(?:duoc\s+)?(?:tien|coc|chuyen khoan|thanh toan|\d)|tra\s+(?:tien|coc|truoc|\d)|dong\s+(?:tien|coc|phi|\d)|nop\s+(?:tien|coc|\d)|coc\s+(?:tien|truoc|\d))/,
  /\b(?:already|has|have|was|were)\s+(?:paid|transferred|wired|remitted|deposited|received)\b/,
  /(?<!\bnot\s+)(?<!\bnever\s+)(?<!\bto\s+)(?<!\bbe\s+)\b(?:paid|received)\s+(?:a\s+|the\s+)?(?:deposit|payment|advance|down\s+payment|\d|[$€£¥]|usd|eur|vnd)\b/,
  /\b(?:deposit|payment)\s+(?:was|has been)\s+(?:paid|received|transferred|wired)\b/,
];

const EXPLICIT_FUTURE_COMMITMENT_PATTERNS: readonly RegExp[] = [
  /\bcam ket\s+(?:thanh toan|chuyen khoan|dat coc|tam ung|tra)\b/,
  /\bhen\s+(?:thanh toan|chuyen khoan|dat coc|tam ung)\b/,
  /\bse\s+(?:thanh toan|chuyen khoan|dat coc|tam ung|tra truoc)\b/,
  /\bse\s+(?:chuyen|tra|dong|nop|coc)\s+(?:tien\b|coc\b|\d)/,
  /\bpromise[ds]?\s+to\s+(?:pay|transfer|wire|remit)\b/,
  /\bcommit(?:s|ted)?\s+to\s+(?:pay|paying|transfer|transferring)\b/,
  /\bpayment\s+commitment\b/,
  /\bwill\s+(?:pay|transfer|wire|remit|send\s+(?:the\s+)?(?:payment|deposit))\b/,
  /\bpay\s+(?:by|before|on)\b/,
];

const PAYMENT_COMMITMENT_PATTERNS: readonly RegExp[] = [
  ...EXPLICIT_FUTURE_COMMITMENT_PATTERNS,
  /\bchuyen khoan\b/,
  /\bdat coc\b/,
  /\btam ung\b/,
  /\bthanh toan\s+(?:dot|truoc|vao|ngay|trong|lan|phan|so tien|theo|bang)\b/,
  /\bthanh toan\s+\d/,
  /\bagreed\s+to\s+(?:pay|transfer|wire|deposit)\b/,
  /\b(?:pay|paying|wire|transfer)\s+(?:a\s+|the\s+)?deposit\b/,
  /\bdeposit\s+(?:of\s+)?(?:\d|[$€£¥]|usd|eur|vnd)/,
  /\badvance\s+payment\b/,
  /\bdown\s+payment\b/,
];

// Detects percentage or fractional deposit/payment expressions referencing a base value (e.g. "đặt cọc 30% giá trị hợp đồng 500 triệu").
const PROPORTIONAL_PAYMENT_RE =
  /(?:\d+(?:[.,]\d+)?\s*%|\b\d+\/\d+\s+(?:gia tri|hop dong|tong|total|contract)\b|\b(?:dat coc|tam ung|tra truoc)\s+\d+\/\d+\b)/;

// Detects amounts labeled as contract/order/total base value rather than the promised payment amount
// (e.g. "Với hợp đồng 500 triệu khách sẽ đặt cọc trước 30/12").
const BASE_VALUE_LABEL_BEFORE_RE =
  /(?:hop dong|gia tri(?:\s+hop dong)?|tong(?:\s+(?:gia tri|hop dong|don hang|bill|hoa don))?|don hang|contract(?:\s+value)?|total(?:\s+(?:value|amount|contract))?|deal\s+value)(?:\s+(?:la|tri gia|khoang|gan|len toi|len den|tuong duong|of|is|worth))?\s*:?$/;

// Detects a base-value noun sitting between the commitment verb and an amount (e.g. "cam kết đặt cọc cho hợp đồng ERP 500 triệu").
const BASE_VALUE_NOUN_IN_BETWEEN_RE =
  /\b(?:hop dong|gia tri|tong|don hang|goi|contract|package|order|deal value)\b/;

// Detects discount/rebate/deduction/penalty labels governing an amount so they are never prefilled as the invoice unitPrice
// (e.g. "nếu được giảm 5 triệu", "chiết khấu 5 triệu", "phí phạt 2 triệu", "discount of 500 USD"). Excludes "giám đốc".
const DISCOUNT_OR_PENALTY_BEFORE_RE =
  /\b(?:giam(?!\s+doc\b)(?:\s+(?:gia|them|bot|truc tiep|duoc|khoang|toi da|den|toi))?|chiet khau(?:\s+(?:them|truc tiep|khoang|toi da))?|khau tru(?:\s+(?:them|khoang))?|(?:phi\s+)?phat(?:\s+(?:tre|cham|vi pham|them|khoang))?|discount(?:ed)?(?:\s+(?:of|by))?|rebate(?:\s+of)?|deduct(?:ed|ion)?(?:\s+(?:of|by))?|penalt(?:y|ies)(?:\s+of)?|late\s+fee(?:s)?(?:\s+of)?)(?:\s+(?:la|khoang|them|of|by))?\s*:?$/;
const DISCOUNT_OR_PENALTY_AFTER_RE = /^(?:discount|off|rebate|penalty|late\s+fee(?:s)?)\b/;

// Detects additive auxiliary fees (shipping, delivery, bank/transfer fees, surcharges), NOT primary service fees ("phí dịch vụ").
// Alone, an auxiliary fee is never prefilled as unitPrice; alongside a primary payment amount, the clause fails closed (amount: null).
const ADDITIVE_FEE_BEFORE_RE =
  /\b(?:(?:phu\s+)?phi\s+(?:van chuyen|ship|giao hang|chuyen khoan|ngan hang|giao dich)|phu phi|(?:shipping|delivery|bank|transfer|wire|transaction|handling)\s+fee(?:s)?|surcharge(?:s)?)(?:\s+(?:la|khoang|them|of|by))?\s*:?$/;
const ADDITIVE_FEE_AFTER_RE = /^(?:(?:shipping|delivery|bank|transfer|wire|transaction|handling)\s+fee(?:s)?|surcharge(?:s)?)\b/;

const RANGE_NUM_PATTERN = '\\d+(?:[.,]\\d+|\\s\\d{3})*';
const RANGE_UNIT_PATTERN =
  '(?:ty|ti|trieu|tr|nghin|ngan|k|million|billion|bn|vnd|usd|eur|gbp|jpy|krw|sgd|aud|cad|chf|cny|hkd|thb|dong|d)';
// Detects amount ranges and alternatives ("từ 50 đến 100 triệu", "50 triệu - 100 triệu", "50 hoặc 100 triệu",
// "từ 20.000.000 đến 50.000.000 đ", "20.000.000 đ - 50.000.000 đ", "$500 - $1,000") so neither bound is prefilled.
const AMOUNT_RANGE_RE = new RegExp(
  `(?:\\btu\\s+)?(?<![\\d/.-])(?:(?:(?:us|hk|nz|nt|au|sg|ca)?[$€£¥₩₹]\\s*)${RANGE_NUM_PATTERN}|\\b${RANGE_NUM_PATTERN})(?:\\s*${RANGE_UNIT_PATTERN}\\b)?\\s*(?:[-\\u2013\\u2212]|\\b(?:den|toi|to|hoac|hay|or)\\b)\\s*(?:(?:(?:us|hk|nz|nt|au|sg|ca)?[$€£¥₩₹]\\s*)${RANGE_NUM_PATTERN}(?:\\s*${RANGE_UNIT_PATTERN}\\b)?|${RANGE_NUM_PATTERN}\\s*${RANGE_UNIT_PATTERN}\\b)`,
);

function findCompletedPaymentIndexInNormClause(normClause: string): number {
  let best = -1;
  for (const re of COMPLETED_PAYMENT_PATTERNS) {
    const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
    const globalRe = new RegExp(re.source, flags);
    let m: RegExpExecArray | null;
    while ((m = globalRe.exec(normClause)) !== null) {
      // In Vietnamese, "mới" after a condition ("nghiệm thu xong mới thanh toán", "sau khi ký mới chuyển khoản")
      // means "only then" (future), not "just completed" (past).
      if (/^moi\s/.test(m[0])) {
        const prefix = normClause.slice(0, m.index);
        if (/\b(?:xong|roi|thi)\s*$/.test(prefix) || /\b(?:sau\s+khi|khi|neu)\b/.test(prefix)) {
          continue;
        }
      }
      if (best === -1 || m.index < best) {
        best = m.index;
      }
      break;
    }
  }
  return best;
}

function isExcludedClause(rawClause: string, normClause: string): boolean {
  if (DIACRITIC_CANCEL_PAYMENT_RE.test(rawClause)) return true;
  if (INTERNAL_REMINDER_EXCLUSION_PATTERNS.some((re) => re.test(normClause))) return true;
  if (NEGATION_EXCLUSION_PATTERNS.some((re) => re.test(normClause))) return true;
  if (OUTGOING_PAYMENT_EXCLUSION_PATTERNS.some((re) => re.test(normClause))) return true;
  if (
    findCompletedPaymentIndexInNormClause(normClause) >= 0 &&
    !EXPLICIT_FUTURE_COMMITMENT_PATTERNS.some((re) => re.test(normClause))
  ) {
    return true;
  }
  return false;
}

function findFirstPatternIndexInClause(clause: string, patterns: readonly RegExp[]): number {
  const norm = normalizeAsciiCorpus(clause);
  let best = -1;
  for (const re of patterns) {
    const m = re.exec(norm);
    if (m && (best === -1 || m.index < best)) {
      best = m.index;
    }
  }
  return best;
}

function findFirstCommitmentIndexInClause(clause: string): number {
  return findFirstPatternIndexInClause(clause, PAYMENT_COMMITMENT_PATTERNS);
}

function findFirstExplicitFutureIndexInClause(clause: string): number {
  return findFirstPatternIndexInClause(clause, EXPLICIT_FUTURE_COMMITMENT_PATTERNS);
}

interface AnalyzedCommitmentLine {
  committedClauses: string[];
  fallbackDeadlineClauses: string[];
  hasContinuationAmountClause: boolean;
}

function isAdditiveAuxiliaryFeeAmount(clause: string, m: IndexedMoneyAmount): boolean {
  const beforeMatch = normalizeAsciiCorpus(clause.slice(Math.max(0, m.index - 40), m.index));
  if (ADDITIVE_FEE_BEFORE_RE.test(beforeMatch)) return true;
  const afterMatch = normalizeAsciiCorpus(clause.slice(m.endIndex, Math.min(clause.length, m.endIndex + 28)));
  return ADDITIVE_FEE_AFTER_RE.test(afterMatch);
}

function filterNonPaymentAmounts(
  clause: string,
  rawMatches: readonly IndexedMoneyAmount[],
): IndexedMoneyAmount[] {
  return rawMatches.filter((m) => {
    const beforeMatch = normalizeAsciiCorpus(clause.slice(Math.max(0, m.index - 40), m.index));
    if (BASE_VALUE_LABEL_BEFORE_RE.test(beforeMatch)) return false;
    if (DISCOUNT_OR_PENALTY_BEFORE_RE.test(beforeMatch)) return false;
    if (ADDITIVE_FEE_BEFORE_RE.test(beforeMatch)) return false;
    const afterMatch = normalizeAsciiCorpus(clause.slice(m.endIndex, Math.min(clause.length, m.endIndex + 28)));
    if (DISCOUNT_OR_PENALTY_AFTER_RE.test(afterMatch)) return false;
    if (ADDITIVE_FEE_AFTER_RE.test(afterMatch)) return false;
    return true;
  });
}

function analyzePaymentCommitmentLine(text: string): AnalyzedCommitmentLine | null {
  const fullNorm = normalizeAsciiCorpus(text);
  if (!fullNorm) return null;

  const clauses = splitPromiseClauses(text);
  const committedClauses: string[] = [];
  const fallbackDeadlineClauses: string[] = [];
  let hasContinuationAmountClause = false;

  for (const clause of clauses) {
    const normClause = normalizeAsciiCorpus(clause);
    if (!normClause) continue;
    if (isExcludedClause(clause, normClause)) continue;
    if (PAYMENT_COMMITMENT_PATTERNS.some((re) => re.test(normClause))) {
      committedClauses.push(clause);
      fallbackDeadlineClauses.push(clause);
    } else if (committedClauses.length > 0) {
      const clauseAmounts = collectMeetingMoneyAmounts(clause);
      if (
        filterNonPaymentAmounts(clause, clauseAmounts).length > 0 ||
        clauseAmounts.some((m) => isAdditiveAuxiliaryFeeAmount(clause, m)) ||
        PROPORTIONAL_PAYMENT_RE.test(normClause)
      ) {
        // Later non-committed clause carrying another payment amount or additive auxiliary fee
        // (e.g. "50 triệu đợt 1, 100 triệu đợt 2" or "50 triệu, phí vận chuyển 2 triệu"):
        // fail closed on amount and skip borrowing its deadline for the earlier installment.
        hasContinuationAmountClause = true;
      } else {
        fallbackDeadlineClauses.push(clause);
      }
    } else {
      fallbackDeadlineClauses.push(clause);
    }
  }

  if (committedClauses.length === 0) return null;
  return {
    committedClauses,
    fallbackDeadlineClauses,
    hasContinuationAmountClause,
  };
}

function selectUniqueMoneyFromMatches(matches: readonly IndexedMoneyAmount[]): ParsedMeetingMoneyAmount | null {
  // Multiple separate payment amounts inside the same clause (even with equal values, e.g. "50 triệu cho thiết kế và 50 triệu cho triển khai")
  // must fail closed to null rather than under-prefilling a single unitPrice.
  if (matches.length !== 1) return null;
  const only = matches[0];
  if (!only) return null;
  return {
    amount: only.amount,
    currency: only.currency,
    isNonVnd: only.isNonVnd,
  };
}

function selectCommittedMoneyAmount(committedClauses: readonly string[]): ParsedMeetingMoneyAmount | null {
  const perClauseSelections: ParsedMeetingMoneyAmount[] = [];
  let sawAdditiveFeeClause = false;
  for (const clause of committedClauses) {
    const rawMatches = collectMeetingMoneyAmounts(clause);
    if (rawMatches.length === 0) continue;

    const normClause = normalizeAsciiCorpus(clause);
    // Never prefill a contract base value when the clause specifies a percentage or fraction ("đặt cọc 30% giá trị hợp đồng 500 triệu").
    if (PROPORTIONAL_PAYMENT_RE.test(normClause)) {
      return null;
    }

    if (rawMatches.some((m) => isAdditiveAuxiliaryFeeAmount(clause, m))) {
      sawAdditiveFeeClause = true;
    }

    // Exclude amounts explicitly labeled as contract/order/total base value or discount/fee/penalty adjustments.
    const matches = filterNonPaymentAmounts(clause, rawMatches);
    if (matches.length === 0) continue;

    // Always require the promised amount to follow the commitment verb (or the explicit future-commitment verb when
    // the clause also mentions an already-completed payment). Also exclude amounts governed by a completed-payment
    // phrase appearing after the future verb, or amounts separated from the commitment verb by a contract/package
    // base-value noun ("cam kết đặt cọc cho hợp đồng ERP 500 triệu").
    const completedIdx = findCompletedPaymentIndexInNormClause(normClause);
    const anchorVerbIdx = completedIdx >= 0
      ? findFirstExplicitFutureIndexInClause(clause)
      : findFirstCommitmentIndexInClause(clause);
    if (anchorVerbIdx < 0) return null;
    // Never prefill a single bound when the clause expresses an amount range ("từ 50 đến 100 triệu", "50 triệu - 100 triệu").
    if (AMOUNT_RANGE_RE.test(normClause.slice(anchorVerbIdx))) return null;
    const upperBoundIdx = completedIdx >= 0 && completedIdx >= anchorVerbIdx ? completedIdx : Number.POSITIVE_INFINITY;
    const postVerbMatches = matches.filter((m) => {
      const normPos = normalizeAsciiCorpus(clause.slice(0, m.index)).length;
      if (normPos < anchorVerbIdx || normPos >= upperBoundIdx) return false;
      const betweenVerbAndAmount = normClause.slice(anchorVerbIdx, normPos);
      if (BASE_VALUE_NOUN_IN_BETWEEN_RE.test(betweenVerbAndAmount)) return false;
      return true;
    });
    if (postVerbMatches.length === 0) return null;
    // If a filtered post-verb additive fee (shipping/bank/surcharge) coexists with a primary payment amount,
    // fail closed (amount: null) so the prefilled draft invoice never silently drops the extra fee.
    const hasPostVerbAdditiveFee = rawMatches.some((m) => {
      const normPos = normalizeAsciiCorpus(clause.slice(0, m.index)).length;
      return normPos >= anchorVerbIdx && normPos < upperBoundIdx && isAdditiveAuxiliaryFeeAmount(clause, m);
    });
    if (hasPostVerbAdditiveFee) return null;
    const postVerbUnique = selectUniqueMoneyFromMatches(postVerbMatches);
    if (!postVerbUnique) return null;
    perClauseSelections.push(postVerbUnique);
  }
  if (perClauseSelections.length === 0) return null;
  if (sawAdditiveFeeClause) return null;
  const distinct = new Map<string, ParsedMeetingMoneyAmount>();
  for (const m of perClauseSelections) {
    distinct.set(`${m.amount}|${m.currency}`, m);
  }
  if (distinct.size !== 1) return null;
  return distinct.values().next().value ?? null;
}

function extractFirstDueDateFromClauses(
  clauses: readonly string[],
  extractor: (clause: string, refDay: string) => string | null,
  refDay: string,
): string | null {
  for (const clause of clauses) {
    const due = extractor(clause, refDay);
    if (due) return due;
  }
  return null;
}

/**
 * Extracts deterministic payment promises STRICTLY from `stage === 'published'` decisions and action items.
 * Honors ADR-0047: unpublished draft text is NEVER returned in `promises`; only when `isRecorder` is true
 * and no published promises exist does `hasUnpublishedDraftPromises` signal "Publish minutes first".
 */
export function extractMeetingPaymentPromises(input: {
  results: MeetingResults | undefined;
  isRecorder: boolean;
  referenceDay?: string | undefined;
}): PaymentPromiseExtractionResult {
  const results = input.results;
  if (!results) {
    return { promises: [], hasUnpublishedDraftPromises: false };
  }

  const refDay = validateIsoCalendarDay(input.referenceDay) ?? vietnamToday();
  const promises: ExtractedPaymentPromise[] = [];
  const seenNormalized = new Map<string, number>();

  const pushCandidate = (candidate: {
    sourceKind: 'decision' | 'action_item';
    sourceId: string | null;
    rawText: string;
    fallbackDueDate?: string | null | undefined;
  }) => {
    // Analyze, parse money/currency/dates, and dedupe on the FULL sanitized text (up to RESULT_DECISION_MAX = 500 chars)
    // while preserving line breaks for clause splitting; only truncate display `citedText`.
    const fullText = sanitizeBridgeText(candidate.rawText);
    const multilineText = sanitizeMultilineBridgeText(candidate.rawText);
    if (!fullText || !multilineText) return;
    const analyzed = analyzePaymentCommitmentLine(multilineText);
    if (!analyzed) return;

    const citedText = sliceCodePoints(fullText, 300);
    const dedupeKey = normalizeAsciiCorpus(fullText);
    const existingIdx = seenNormalized.get(dedupeKey);
    const parsedMoney = analyzed.hasContinuationAmountClause
      ? null
      : selectCommittedMoneyAmount(analyzed.committedClauses);
    // Priority: committed-clause deadline-cued date -> structured server `whenDate` -> other active-clause deadline-cued date (skipped if committed clause had an unparsed/rejected deadline cue, or continuation installment clauses) -> committed-clause uncued full date -> committed-clause cued d/m.
    // Non-committed clauses never contribute uncued dates (e.g. "Hợp đồng ký 20/12/2026") as the payment due date.
    const committedDeadline = extractFirstDueDateFromClauses(
      analyzed.committedClauses,
      extractDeadlineCuedDueDate,
      refDay,
    );
    const skipOtherClauseDeadlineFallback =
      committedDeadline === null && analyzed.committedClauses.some((clause) => hasUnparsedDeadlineCueInClause(clause));
    const parsedDue =
      committedDeadline ??
      validateIsoCalendarDay(candidate.fallbackDueDate) ??
      (skipOtherClauseDeadlineFallback
        ? null
        : extractFirstDueDateFromClauses(analyzed.fallbackDeadlineClauses, extractDeadlineCuedDueDate, refDay)) ??
      extractFirstDueDateFromClauses(analyzed.committedClauses, extractExplicitFullDueDate, refDay) ??
      extractFirstDueDateFromClauses(analyzed.committedClauses, extractCuedDayMonthDueDate, refDay);

    if (existingIdx !== undefined) {
      const existing = promises[existingIdx];
      if (existing && !existing.dueDate && parsedDue) {
        promises[existingIdx] = { ...existing, dueDate: parsedDue };
      }
      return;
    }

    if (promises.length >= 5) return;
    seenNormalized.set(dedupeKey, promises.length);
    promises.push({
      id: `${candidate.sourceKind}:${candidate.sourceId ?? String(promises.length)}`,
      sourceKind: candidate.sourceKind,
      sourceId: candidate.sourceId,
      citedText,
      amount: parsedMoney?.amount ?? null,
      currency: parsedMoney?.currency ?? 'VND',
      isNonVnd: parsedMoney?.isNonVnd ?? false,
      dueDate: parsedDue,
    });
  };

  // Scan ONLY published decisions (ADR-0047).
  const publishedDecisions = results.published?.decisions ?? [];
  for (let i = 0; i < publishedDecisions.length; i += 1) {
    const decision = publishedDecisions[i];
    if (typeof decision === 'string') {
      pushCandidate({
        sourceKind: 'decision',
        sourceId: `d-${i}`,
        rawText: decision,
      });
    }
  }

  // Scan ONLY published, non-dismissed action items (ADR-0047).
  for (const item of results.items) {
    if (item.stage !== 'published' || item.status === 'dismissed') continue;
    pushCandidate({
      sourceKind: 'action_item',
      sourceId: item.id,
      rawText: item.title,
      fallbackDueDate: item.whenDate,
    });
  }

  if (promises.length > 0 || !input.isRecorder) {
    return { promises, hasUnpublishedDraftPromises: false };
  }

  // Recorder-only check for unpublished draft promises (never returning draft content or amounts).
  let hasUnpublishedDraftPromises = false;
  for (const draftDecision of results.draft?.decisions ?? []) {
    if (typeof draftDecision === 'string' && analyzePaymentCommitmentLine(sanitizeMultilineBridgeText(draftDecision)) !== null) {
      hasUnpublishedDraftPromises = true;
      break;
    }
  }
  if (!hasUnpublishedDraftPromises) {
    for (const item of results.items) {
      if (item.stage === 'draft' && item.status !== 'dismissed' && analyzePaymentCommitmentLine(sanitizeMultilineBridgeText(item.title)) !== null) {
        hasUnpublishedDraftPromises = true;
        break;
      }
    }
  }

  return { promises: [], hasUnpublishedDraftPromises };
}

/**
 * Builds ADR-0050 browser handoff search params for `/$slug/sales-invoices` from a published payment promise.
 * CRITICAL currency guard: non-VND promises (e.g. USD/EUR) AND global-pack orgs whose invoice base currency
 * is not VND NEVER prefill raw VND numbers into `unitPrice`.
 */
export function buildPaymentPromiseInvoiceSearch(input: {
  promise: ExtractedPaymentPromise;
  meetingId: string;
  meetingTitle?: string | null | undefined;
  partyId?: string | null | undefined;
  buyerName?: string | null | undefined;
  /** Active org invoice currency (defaults to 'VND'; global-pack orgs pass their baseCurrency). */
  invoiceCurrency?: string | null | undefined;
  locale: BridgeLocale;
}): SalesInvoiceHandoffSearch {
  const copy = DEAL_FINANCE_BRIDGE_COPY[input.locale].paymentPromise;
  const shortId = sanitizeBridgeText(input.meetingId).replace(/[^0-9a-zA-Z]/g, '').slice(0, 8) || 'meeting';
  const refParts = [
    `${copy.meetingRefPrefix} ${shortId}`,
    input.promise.dueDate ? input.promise.dueDate : '',
  ].filter(Boolean);
  const reference = sliceCodePoints(refParts.join(' · '), ACCEPTANCE_SEARCH_REFERENCE_MAX);

  const cleanTitle = sanitizeBridgeText(input.meetingTitle, 100);
  const rawDesc = cleanTitle
    ? `${copy.invoiceDescPrefix} (${cleanTitle}): ${input.promise.citedText}`
    : `${copy.invoiceDescPrefix}: ${input.promise.citedText}`;
  const description = sliceCodePoints(sanitizeBridgeText(rawDesc), ACCEPTANCE_SEARCH_DESCRIPTION_MAX);

  const resolvedInvoiceCurrency =
    typeof input.invoiceCurrency === 'string' && input.invoiceCurrency.trim() !== ''
      ? input.invoiceCurrency.trim().toUpperCase()
      : 'VND';
  // Only prefill unitPrice when amount is valid, denominated in VND, AND the active org invoices in VND.
  const canPrefillVndUnitPrice =
    input.promise.amount !== null && !input.promise.isNonVnd && resolvedInvoiceCurrency === 'VND';

  const candidate: Record<string, unknown> = {
    description,
    reference,
    ...(canPrefillVndUnitPrice ? { quantity: '1', unitPrice: input.promise.amount } : {}),
    ...(input.partyId ? { partyId: input.partyId } : {}),
    ...(input.buyerName ? { buyerName: sanitizeBridgeText(input.buyerName, 200) } : {}),
    // Preserve `meeting_payment_promise` for ADR-0050 handoff tracking; Finance route banner copy (`sales-invoices.tsx`)
    // is out of scope for this meetings-slice PR and tracked as a Finance follow-up.
    sourceKind: 'meeting_payment_promise',
  };

  return parseSalesInvoiceHandoffSearch(candidate);
}
