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
    .replace(/Đ/g, 'D')
    .replace(/đ/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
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
  /\bgia\s+(?:hoi\s+)?cao\b/,
  /\bvuong mac\s+(?:ve\s+)?gia\b/,
  /\bchi phi\s+(?:hoi\s+)?cao\b/,
  /\bvuot\s+ngan sach\b/,
  /\bngan sach\s+(?:khong du|han che|thap|vuot)\b/,
  /\bxin\s+giam gia\b/,
  /\byeu cau\s+(?:giam gia|chiet khau)\b/,
  /\bde nghi\s+(?:giam gia|chiet khau)\b/,
  /\bcan nhac\s+(?:ve\s+)?(?:gia|chi phi|ngan sach)\b/,
  /\bchua chot\s+(?:duoc\s+)?gia\b/,
  /\bphan doi\s+gia\b/,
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
  /(?<!\bkhong\s+)(?<!\bchua\s+)\bda chot gia\b/,
  /(?<!\bkhong\s+)(?<!\bchua\s+)\bdong y gia\b/,
  /(?<!\bkhong\s+)(?<!\bchua\s+)\bchot bao gia\b/,
  /(?<!\bkhong\s+)(?<!\bchua\s+)\bxac nhan bao gia\b/,
  /(?<!\bkhong\s+)(?<!\bchua\s+)\bda ky hop dong\b/,
  /(?<!\bkhong\s+)(?<!\bchua\s+)\bthong nhat gia\b/,
  /(?<!\bnot\s+)(?<!\bnever\s+)\bagreed on price\b/,
  /(?<!\bnot\s+)(?<!\bnever\s+)\bapproved pricing\b/,
  /(?<!\bnot\s+)(?<!\bnever\s+)\bpricing approved\b/,
  /(?<!\bno\s+)(?<!\bnot\s+)\bconfirmed next step\b/,
  /(?<!\bnot\s+)\bsigned contract\b/,
];

function hasUnresolvedPricingObjection(meetings: readonly DealRiskMeetingSnapshot[]): boolean {
  const publishedChunks: string[] = [];
  for (const m of meetings) {
    if (m.publishedSummary) {
      publishedChunks.push(sanitizeBridgeText(m.publishedSummary));
    }
    for (const decision of m.publishedDecisions ?? []) {
      const clean = sanitizeBridgeText(decision);
      if (clean) publishedChunks.push(clean);
    }
  }
  if (publishedChunks.length === 0) return false;
  const corpus = normalizeAsciiCorpus(publishedChunks.join(' '));
  if (!corpus) return false;
  const matchedObjection = PRICING_OBJECTION_PATTERNS.some((re) => re.test(corpus));
  if (!matchedObjection) return false;
  const matchedResolution = PRICING_RESOLUTION_PATTERNS.some((re) => re.test(corpus));
  return !matchedResolution;
}

/**
 * Evaluates deterministic Deal-Stalled / Next-Step meeting risk signals using Vietnam UTC+7 day boundaries.
 * Closed, won, or lost deals ALWAYS return `risk: 'none'`.
 */
export function evaluateDealMeetingRisk(input: EvaluateDealMeetingRiskInput): DealMeetingRiskResult {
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
  const suggestedTaskTitle = sanitizeBridgeText(
    cleanMeetingTitle
      ? `${DEAL_FINANCE_BRIDGE_COPY.vi.stalled.defaultTaskPrefix}: ${cleanMeetingTitle}`
      : DEAL_FINANCE_BRIDGE_COPY.vi.stalled.defaultTaskPrefix,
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

const VI_THOUSANDS_RE = /^\d{1,3}(?:\.\d{3})+(?:,\d{1,4})?$/;
const EN_THOUSANDS_RE = /^\d{1,3}(?:,\d{3})+(?:\.\d{1,4})?$/;
const SPACE_THOUSANDS_RE = /^\d{1,3}(?:\s\d{3})+(?:[.,]\d{1,4})?$/;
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

const FOREIGN_ISO_CURRENCIES = new Set([
  'USD', 'EUR', 'SGD', 'JPY', 'GBP', 'AUD', 'CNY', 'RMB',
  'KRW', 'THB', 'CAD', 'CHF', 'HKD', 'TWD', 'MYR', 'IDR',
  'PHP', 'NZD', 'INR', 'SEK', 'NOK', 'DKK', 'AED', 'SAR',
]);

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
  const norm = normalizeAsciiCorpus(trimmed);
  if (norm === 'vnd' || norm === 'dong' || norm === 'd') return 'VND';
  if (norm === 'usd' || norm === 'us$' || norm === 'do' || norm === 'do la' || norm === 'dollar' || norm === 'dollars') return 'USD';
  if (norm === 'eur' || norm === 'euro' || norm === 'euros') return 'EUR';
  if (norm === 'sgd' || norm === 's$') return 'SGD';
  if (norm === 'jpy' || norm === 'yen') return 'JPY';
  if (norm === 'gbp' || norm === 'pound' || norm === 'pounds') return 'GBP';
  if (norm === 'aud' || norm === 'a$') return 'AUD';
  if (norm === 'cny' || norm === 'rmb') return 'CNY';
  if (norm === 'krw' || norm === 'won') return 'KRW';
  if (norm === 'thb' || norm === 'baht') return 'THB';
  const upper = trimmed.toUpperCase();
  if (FOREIGN_ISO_CURRENCIES.has(upper)) return upper;
  return null;
}

const NUMBER_CORE = '(?:\\d{1,3}(?:\\.\\d{3})+(?:,\\d{1,4})?|\\d{1,3}(?:,\\d{3})+(?:\\.\\d{1,4})?|\\d{1,3}(?:\\s\\d{3})+(?:[.,]\\d{1,4})?|\\d+(?:[.,]\\d{1,4})?)';
const SCALE_UNIT_SRC = '(?:t[yỷỉi]|tri[eệ]u|ngh[iì]n|ng[aà]n|billion|million|bn|tr|k)';
const SUFFIX_CURRENCY_SRC = '(?:vn[dđ]|đ[oồ]ng|dong|euros?|y[eê]n|pounds?|won|baht|dollars?|đô\\s+la|do\\s+la|đô|usd|eur|sgd|jpy|gbp|aud|cny|rmb|krw|thb|cad|chf|hkd|twd|myr|idr|php|nzd|inr|₫|đ|\\$|€|£|¥|₩|฿)';
const PREFIX_CURRENCY_SRC = '(?:us\\$|s\\$|a\\$|usd|eur|sgd|jpy|gbp|aud|cny|krw|thb|cad|chf|hkd|twd|vnd|\\$|€|£|¥|₩|฿)';
const NOT_LETTER_AFTER = '(?![a-zA-Z\\u00C0-\\u024F\\u1E00-\\u1EFF])';
const NOT_NUM_CONT_AFTER = '(?!\\d|[.,]\\d|\\/(?=\\d))';

// Matches either:
// 1. Prefix currency + number + optional scale unit (e.g. "$500", "USD 1,250.50", "$1.5 million.")
// 2. Number + scale unit + optional suffix currency (e.g. "50 triệu.", "1,5 tỷ", "1,5 triệu USD.", "2 triệu euro", "500k")
// 3. Number + suffix currency (e.g. "25.000.000 đ,", "15,000,000 VND.", "500 USD.")
// Uses `(?!\\d|[.,]\\d|\\/(?=\\d))` instead of rejecting trailing sentence punctuation `.` / `,` / `/thang`,
// preventing regex backtracking from silently dropping scale units or foreign currency tags.
const MONEY_EXPRESSION_RE = new RegExp(
  `(?<![0-9a-zA-Z.,+\\-−/])(?:(?<prefixCur>${PREFIX_CURRENCY_SRC})\\s*(?<prefixNum>${NUMBER_CORE})${NOT_NUM_CONT_AFTER}(?:\\s*(?<prefixScale>${SCALE_UNIT_SRC})${NOT_LETTER_AFTER})?|(?<suffixNum>${NUMBER_CORE})${NOT_NUM_CONT_AFTER}(?:\\s*(?<scale>${SCALE_UNIT_SRC})${NOT_LETTER_AFTER}(?:\\s*(?<scaleCur>${SUFFIX_CURRENCY_SRC})${NOT_LETTER_AFTER})?|\\s*(?<suffixCur>${SUFFIX_CURRENCY_SRC})${NOT_LETTER_AFTER}))`,
  'giu',
);

const COMPOUND_SEGMENT_RE = new RegExp(
  `^\\s+(?<segNum>${NUMBER_CORE})${NOT_NUM_CONT_AFTER}\\s*(?<segScale>${SCALE_UNIT_SRC})${NOT_LETTER_AFTER}`,
  'iu',
);
const COMPOUND_HALF_RE = /^\s+(?:rưỡi|ruoi)(?![a-zA-Z\u00C0-\u024F\u1E00-\u1EFF])/iu;
const TRAILING_CURRENCY_RE = new RegExp(`^\\s*(?<cur>${SUFFIX_CURRENCY_SRC})${NOT_LETTER_AFTER}`, 'iu');
const TRAILING_UNKNOWN_ISO_RE = /^\s+([A-Z]{3})(?![a-zA-Z\u00C0-\u024F\u1E00-\u1EFF])/u;
const TRAILING_SPACE_THOUSANDS_RE = /^\s+\d{3}(?!\d)/;

/**
 * Parses the first valid money expression from VI/EN text using @ludy/l10n-vn Decimal arithmetic.
 * Supports compound Vietnamese amounts (`1 tỷ 200 triệu`, `1 triệu 500 nghìn`, `1 tỷ rưỡi`),
 * rejects <= 0, non-finite, malformed, negative (`-`, `âm`), or > 999,999,999,999 amounts,
 * and preserves foreign currency tags so non-VND amounts never bypass the currency guard.
 */
export function parseMeetingMoneyAmount(rawText: string): ParsedMeetingMoneyAmount | null {
  const text = sanitizeBridgeText(rawText);
  if (!text) return null;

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
    const base = parseCanonicalDecimalToken(rawNum);
    if (!base) continue;

    const multiplier = multiplierForScaleUnit(rawScale);
    if (!multiplier) continue;

    let cursor = endIdx;
    let rest = text.slice(cursor);

    // Guard against truncated space-grouped numbers when followed by another 3-digit group (e.g. "VND 25 000 000").
    if (!rawScale && !groups.suffixCur && TRAILING_SPACE_THOUSANDS_RE.test(rest)) {
      continue;
    }

    let total = base.times(multiplier);
    let lastMultiplier = multiplier;

    // Handle compound Vietnamese scale phrases when a scale unit was matched (e.g. "1 tỷ 200 triệu", "1 triệu 500 nghìn", "1 tỷ rưỡi").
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
      if (consumedCompound && !rawCur) {
        const trailingCur = TRAILING_CURRENCY_RE.exec(rest);
        if (trailingCur?.groups?.cur) {
          rawCur = trailingCur.groups.cur;
          cursor += trailingCur[0].length;
          rest = text.slice(cursor);
        }
      }
    }

    // Check for any trailing currency token not yet captured (prevents silently defaulting foreign amounts to VND).
    if (!rawCur) {
      const trailingCur = TRAILING_CURRENCY_RE.exec(rest);
      if (trailingCur?.groups?.cur) {
        rawCur = trailingCur.groups.cur;
        cursor += trailingCur[0].length;
        rest = text.slice(cursor);
      } else {
        const unknownIso = TRAILING_UNKNOWN_ISO_RE.exec(rest);
        if (unknownIso?.[1] && FOREIGN_ISO_CURRENCIES.has(unknownIso[1])) {
          rawCur = unknownIso[1];
        }
      }
    }

    if (!total.isFinite() || total.lte(ZERO_MONEY) || total.gt(MAX_PROMISE_MONEY)) {
      continue;
    }

    const currency = currencyCodeFromToken(rawCur) ?? 'VND';
    return {
      amount: toMoney(total),
      currency,
      isNonVnd: currency !== 'VND',
    };
  }
  return null;
}

// --- Real-calendar-validated due date extraction ---

const ISO_DATE_IN_TEXT_RE = /(?<!\d)(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)/g;
const DMY_DATE_IN_TEXT_RE = /(?<!\d)(\d{1,2})([/.-])(\d{1,2})\2(\d{4})(?!\d)/g;
const VI_NAMED_DATE_RE = /ng[aà]y\s+(\d{1,2})\s+th[aá]ng\s+(\d{1,2})(?:\s+n[aă]m\s+(\d{4}))?/giu;
const CUED_DM_DATE_IN_TEXT_RE =
  /(?:(?<![\p{L}\p{N}_])(?:ng[aà]y|tr[uư][oớ]c|v[aà]o|h[aạ]n|[đd][eế]n|t[oớ]i|by|before|on|due|until)\s+)(?<day>\d{1,2})\/(?<month>\d{1,2})(?![\d/%])/giu;

function resolveYearForDayMonth(day: number, month: number, referenceDay: string): string | null {
  const ref = validateIsoCalendarDay(referenceDay);
  if (!ref) return null;
  const refYear = Number(ref.slice(0, 4));
  const candidateSameYear = formatValidCalendarDay(refYear, month, day);
  if (candidateSameYear !== null && candidateSameYear >= ref) {
    return candidateSameYear;
  }
  // If the month/day already passed in referenceYear, roll to next year only if valid in that year.
  if (candidateSameYear !== null && candidateSameYear < ref) {
    return formatValidCalendarDay(refYear + 1, month, day);
  }
  // If e.g. 29/02 is invalid in referenceYear, never silently roll or coerce an impossible date.
  return null;
}

function extractExplicitFullDueDate(text: string, referenceDay: string): string | null {
  ISO_DATE_IN_TEXT_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ISO_DATE_IN_TEXT_RE.exec(text)) !== null) {
    const valid = formatValidCalendarDay(Number(m[1]), Number(m[2]), Number(m[3]));
    if (valid) return valid;
  }

  DMY_DATE_IN_TEXT_RE.lastIndex = 0;
  while ((m = DMY_DATE_IN_TEXT_RE.exec(text)) !== null) {
    const valid = formatValidCalendarDay(Number(m[4]), Number(m[3]), Number(m[1]));
    if (valid) return valid;
  }

  VI_NAMED_DATE_RE.lastIndex = 0;
  while ((m = VI_NAMED_DATE_RE.exec(text)) !== null) {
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
    const before = normalizeAsciiCorpus(text.slice(Math.max(0, m.index - 20), m.index));
    if (/\b(?:dot|lan|phan|ty le|giai doan|ky)$/.test(before)) {
      continue;
    }
    const day = Number(m.groups?.day);
    const month = Number(m.groups?.month);
    const resolved = resolveYearForDayMonth(day, month, referenceDay);
    if (resolved) return resolved;
  }
  return null;
}

/**
 * Extracts a real-calendar-validated due date (YYYY-MM-DD) from VI/EN payment promise text.
 * Supports `yyyy-mm-dd`, `dd/mm/yyyy`, `ngay D thang M (nam YYYY)?`, and date-cued `dd/mm`
 * (rejecting payment installment fractions such as `dot 1/3` or `dat coc 1/2`).
 */
export function extractPaymentDueDate(
  rawText: string,
  referenceDay: string = vietnamToday(),
): string | null {
  const text = sanitizeBridgeText(rawText);
  if (!text) return null;
  return extractExplicitFullDueDate(text, referenceDay) ?? extractCuedDayMonthDueDate(text, referenceDay);
}

// --- Payment Promise Commitment Detection with Negation, Completed-Payment & Internal-Reminder Guards ---

const NEGATION_EXCLUSION_PATTERNS: readonly RegExp[] = [
  /\bkhong\s+(?:the\s+|dong y\s+|cam ket\s+|co kha nang\s+|muon\s+)?(?:thanh toan|chuyen khoan|dat coc|tam ung|tra tien|dong tien)\b/,
  /\bchua\s+(?:the\s+|duoc\s+|co\s+|dong y\s+|cam ket\s+)?(?:thanh toan|chuyen khoan|dat coc|tam ung|tra tien|dong tien)\b/,
  /\btu choi\s+(?:thanh toan|chuyen khoan|dat coc|tam ung)\b/,
  /\bhuy\s+(?:thanh toan|chuyen khoan|dat coc|tam ung)\b/,
  /\bngung\s+(?:thanh toan|chuyen khoan)\b/,
  /\bhoan\s+thanh toan\s+vo thoi han\b/,
  /\bcannot\s+(?:pay|transfer|wire|remit|deposit)\b/,
  /\bcan't\s+(?:pay|transfer|wire|remit|deposit)\b/,
  /\bwill not\s+(?:pay|transfer|wire|remit|deposit)\b/,
  /\bwon't\s+(?:pay|transfer|wire|remit|deposit)\b/,
  /\bunable to\s+(?:pay|transfer|wire|remit|deposit)\b/,
  /\brefus(?:e|ed|es|ing)\s+to\s+(?:pay|transfer|wire|remit|deposit)\b/,
  /\bdeclin(?:e|ed|es|ing)\s+to\s+(?:pay|transfer|wire|remit|deposit)\b/,
  /\b(?:has|have|did)\s+not\s+agreed?\s+to\s+(?:pay|transfer|wire|remit|deposit)\b/,
  /\b(?:hasn't|haven't|didn't)\s+agreed?\s+to\s+(?:pay|transfer|wire|remit|deposit)\b/,
  /\bnot\s+(?:yet\s+)?(?:paid|paying|going to pay)\b/,
  /\b(?:didn't|did not|haven't|have not)\s+pay\b/,
  /\bno\s+(?:payment|deposit|transfer)\b/,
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
  /\b(?:da|vua|moi)\s+(?:thanh toan|chuyen khoan|dat coc|tam ung|dong tien|nop tien)\b/,
  /\b(?:already|has|have)\s+(?:paid|transferred|wired|remitted|deposited)\b/,
];

const EXPLICIT_FUTURE_COMMITMENT_PATTERNS: readonly RegExp[] = [
  /\bcam ket\s+(?:thanh toan|chuyen khoan|dat coc|tam ung|tra)\b/,
  /\bhen\s+(?:thanh toan|chuyen khoan|dat coc|tam ung)\b/,
  /\bse\s+(?:thanh toan|chuyen khoan|dat coc|tam ung|tra truoc)\b/,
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
  /\bdeposit\s+(?:of\s+)?(?:\d|[\$€£¥]|usd|eur|vnd)/,
  /\badvance\s+payment\b/,
  /\bdown\s+payment\b/,
];

function isPaymentCommitmentLine(text: string): boolean {
  const norm = normalizeAsciiCorpus(text);
  if (!norm) return false;
  if (NEGATION_EXCLUSION_PATTERNS.some((re) => re.test(norm))) return false;
  if (INTERNAL_REMINDER_EXCLUSION_PATTERNS.some((re) => re.test(norm))) return false;
  // Exclude already-completed payments ("Khách đã chuyển khoản 50 triệu") unless an explicit future commitment also appears.
  if (
    COMPLETED_PAYMENT_PATTERNS.some((re) => re.test(norm)) &&
    !EXPLICIT_FUTURE_COMMITMENT_PATTERNS.some((re) => re.test(norm))
  ) {
    return false;
  }
  return PAYMENT_COMMITMENT_PATTERNS.some((re) => re.test(norm));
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
    const citedText = sanitizeBridgeText(candidate.rawText, 300);
    if (!citedText || !isPaymentCommitmentLine(citedText)) return;

    const dedupeKey = normalizeAsciiCorpus(citedText);
    const existingIdx = seenNormalized.get(dedupeKey);
    const parsedMoney = parseMeetingMoneyAmount(citedText);
    // Prefer explicit full calendar dates first, then structured server-parsed `whenDate`, then cue-prefixed `d/m`.
    const parsedDue =
      extractExplicitFullDueDate(citedText, refDay) ??
      validateIsoCalendarDay(candidate.fallbackDueDate) ??
      extractCuedDayMonthDueDate(citedText, refDay);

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
    if (typeof draftDecision === 'string' && isPaymentCommitmentLine(sanitizeBridgeText(draftDecision))) {
      hasUnpublishedDraftPromises = true;
      break;
    }
  }
  if (!hasUnpublishedDraftPromises) {
    for (const item of results.items) {
      if (item.stage === 'draft' && item.status !== 'dismissed' && isPaymentCommitmentLine(sanitizeBridgeText(item.title))) {
        hasUnpublishedDraftPromises = true;
        break;
      }
    }
  }

  return { promises: [], hasUnpublishedDraftPromises };
}

/**
 * Builds ADR-0050 browser handoff search params for `/$slug/sales-invoices` from a published payment promise.
 * CRITICAL currency guard: non-VND promises (e.g. USD/EUR) NEVER prefill raw foreign numbers into VND `unitPrice`.
 */
export function buildPaymentPromiseInvoiceSearch(input: {
  promise: ExtractedPaymentPromise;
  meetingId: string;
  meetingTitle?: string | null | undefined;
  partyId?: string | null | undefined;
  buyerName?: string | null | undefined;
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

  // Only prefill unitPrice when amount is valid AND denominated in VND.
  const canPrefillVndUnitPrice = input.promise.amount !== null && !input.promise.isNonVnd;

  const candidate: Record<string, unknown> = {
    description,
    reference,
    ...(canPrefillVndUnitPrice ? { quantity: '1', unitPrice: input.promise.amount } : {}),
    ...(input.partyId ? { partyId: input.partyId } : {}),
    ...(input.buyerName ? { buyerName: sanitizeBridgeText(input.buyerName, 200) } : {}),
    sourceKind: 'meeting_payment_promise',
  };

  return parseSalesInvoiceHandoffSearch(candidate);
}
