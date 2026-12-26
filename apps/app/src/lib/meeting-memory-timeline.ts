// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic Meeting Memory & Risk/Pricing Timeline engine (Initiative 4M-2, #13104).
// 100% AI-off (zero LLM calls): classifies HighlightReelItem quotes with a linear-time ReDoS-free
// Vietnamese accent-folded keyword matcher into pricing / risk / decision signals, merges published
// decisions and open commitments, computes Vietnam UTC+7 overdue status, sanitizes display text
// (zero raw UUID leakage), and owns self-contained VI/EN copy.
import {
  type DecisionRegister,
  type DecisionRegisterRow,
  type HighlightReel,
  type HighlightReelItem,
  type OpenActionItemRow,
  type OpenActionItemsResponse,
  type SeriesOpenItem,
} from '@ludy/kernel-contract';
import {
  CROSS_MEETING_DECISIONS_FETCH_LIMIT,
  CROSS_MEETING_OPEN_ACTIONS_FETCH_LIMIT,
  resolveRollupActionOwner,
  sanitizeRollupText,
  toVietnamCalendarDay,
  validateIsoCalendarDay,
  type CrossMeetingLinkedSummary,
  type RollupOrgMember,
} from './cross-meeting-rollup.ts';

export type MeetingMemoryTargetKind = 'deal' | 'party' | 'project';
export type MeetingMemorySignalKind = 'pricing' | 'risk' | 'decision';
export type MeetingMemoryFilter = 'all' | 'pricing' | 'risk' | 'decision' | 'open';
export type MeetingMemoryLocale = 'vi' | 'en';

export const MEETING_MEMORY_FILTERS: readonly MeetingMemoryFilter[] = [
  'all',
  'pricing',
  'risk',
  'decision',
  'open',
] as const;

export const MEETING_MEMORY_REEL_LIMIT = 15;
export const MEETING_MEMORY_OPEN_ACTIONS_LIMIT = CROSS_MEETING_OPEN_ACTIONS_FETCH_LIMIT;
export const MEETING_MEMORY_DECISIONS_LIMIT = CROSS_MEETING_DECISIONS_FETCH_LIMIT;
export const MEETING_MEMORY_VISIBLE_LIMIT = 8;
export const MEETING_MEMORY_LATEST_MEETINGS_LIMIT = 3;

export const MEETING_MEMORY_ALLOWED_ROLES: ReadonlySet<string> = new Set([
  'owner',
  'admin',
  'member',
]);

const HIGHLIGHT_SECOND_MAX = 86_400;
const QUOTE_MAX_CHARS = 220;
const TITLE_MAX_CHARS = 160;
const SPEAKER_MAX_CHARS = 80;
const EN_LOCALE_RE = /^en(?:-|$)/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WHITESPACE_RUN_RE = /\s+/gu;
const VALID_TASK_STATUSES: ReadonlySet<string> = new Set([
  'todo',
  'in_progress',
  'waiting',
  'in_review',
]);

// Vietnamese accented phrases matched on NFC-lowercased tokens whenever the quote contains
// Vietnamese diacritics, avoiding false-positive collisions from diacritic stripping (e.g.
// "tham gia ban chỉ đạo", "chuyên gia bán hàng", "chuyên gia gọi lại", "đợi thư", "trao đổi thử").
const PRICING_ACCENTED_PHRASES: readonly string[] = [
  ' giá ',
  ' báo giá ',
  ' bảng giá ',
  ' đơn giá ',
  ' giảm giá ',
  ' mức giá ',
  ' giá bán ',
  ' giá dịch vụ ',
  ' giá gói ',
  ' giá hợp đồng ',
  ' chiết khấu ',
  ' thanh toán ',
  ' đặt cọc ',
  ' ngân sách ',
];
const PRICING_ACCENTED_EXCLUSIONS: readonly string[] = [' đánh giá ', ' giá trị '];

const RISK_ACCENTED_TOKEN_PHRASES: readonly (readonly string[])[] = [
  ['rủi', 'ro'],
  ['chậm'],
  ['trễ'],
  ['vướng'],
  ['từ', 'chối'],
  ['đối', 'thủ'],
  ['hủy'],
  ['huỷ'],
  ['phát', 'sinh'],
];

const RISK_UNACCENTED_VI_TOKEN_PHRASES: readonly (readonly string[])[] = [
  ['rui', 'ro'],
  ['cham', 'tien', 'do'],
  ['cham', 'ban', 'giao'],
  ['tre', 'han'],
  ['tre', 'tien', 'do'],
  ['vuong', 'mac'],
  ['tu', 'choi'],
  ['doi', 'thu'],
  ['huy', 'don'],
  ['huy', 'hop', 'dong'],
  ['huy', 'du', 'an'],
  ['huy', 'lich'],
  ['phat', 'sinh'],
];

const RISK_EN_TOKEN_PHRASES: readonly (readonly string[])[] = [
  ['risk'],
  ['risks'],
  ['risky'],
  ['delay'],
  ['delays'],
  ['delayed'],
  ['blocker'],
  ['blockers'],
  ['blocked'],
  ['objection'],
  ['objections'],
  ['competitor'],
  ['competitors'],
];

// Tokenized decision phrases (1 to 3 tokens) paired with clause-scoped negation/pending lookback
// windows (up to 3 tokens prior within the same clause), preventing negated or blocked/pending
// approvals ("chưa được phê duyệt", "đang vướng phê duyệt", "has not been approved") from matching.
const DECISION_ACCENTED_TOKEN_PHRASES: readonly (readonly string[])[] = [
  ['chốt'],
  ['thống', 'nhất'],
  ['đồng', 'ý'],
  ['phê', 'duyệt'],
  ['quyết', 'định'],
];

const DECISION_UNACCENTED_VI_TOKEN_PHRASES: readonly (readonly string[])[] = [
  ['thong', 'nhat'],
  ['dong', 'y'],
  ['phe', 'duyet'],
  ['quyet', 'dinh'],
  ['chot', 'hop', 'dong'],
  ['chot', 'phuong', 'an'],
  ['chot', 'lo', 'trinh'],
  ['chot', 'gia'],
];

const DECISION_EN_TOKEN_PHRASES: readonly (readonly string[])[] = [
  ['agreed'],
  ['agree'],
  ['approved'],
  ['approve'],
  ['decided'],
  ['decide'],
  ['decision'],
  ['decisions'],
];

const NEGATION_WINDOW = 3;

const ACCENTED_VI_NEGATORS: ReadonlySet<string> = new Set([
  'không',
  'chưa',
  'chẳng',
  'đừng',
]);

const ACCENTED_VI_DECISION_BLOCKERS: ReadonlySet<string> = new Set([
  'không',
  'chưa',
  'chẳng',
  'đừng',
  'vướng',
  'chờ',
  'đợi',
  'cần',
]);

const UNACCENTED_VI_NEGATORS: ReadonlySet<string> = new Set([
  'khong',
  'chua',
  'chang',
]);

const UNACCENTED_VI_DECISION_BLOCKERS: ReadonlySet<string> = new Set([
  'khong',
  'chua',
  'chang',
  'vuong',
  'can',
]);

const ACCENTED_VI_QUESTION_ENDINGS: ReadonlySet<string> = new Set(['không', 'chưa']);

const UNACCENTED_VI_QUESTION_ENDINGS: ReadonlySet<string> = new Set(['khong', 'chua']);

const EN_NEGATORS: ReadonlySet<string> = new Set([
  'not',
  'never',
  'no',
  'without',
  'cannot',
  'cant',
  'wont',
  'dont',
  'didnt',
  'hasnt',
  'havent',
  'wasnt',
  'isnt',
  'arent',
]);

const EN_DECISION_BLOCKERS: ReadonlySet<string> = new Set([
  ...EN_NEGATORS,
  'pending',
  'awaiting',
  'waiting',
  'needs',
  'need',
  'blocked',
]);

// Combined EN + VI negator/blocker sets so mixed Vietnamese-English quotes
// (e.g. "Khách chưa approve", "Dự án không bị delay", "Không có blocker nào") are handled accurately.
const EN_PLUS_ACCENTED_VI_NEGATORS: ReadonlySet<string> = new Set([
  ...EN_NEGATORS,
  ...ACCENTED_VI_NEGATORS,
]);

const EN_PLUS_UNACCENTED_VI_NEGATORS: ReadonlySet<string> = new Set([
  ...EN_NEGATORS,
  ...UNACCENTED_VI_NEGATORS,
]);

const EN_PLUS_ACCENTED_VI_DECISION_BLOCKERS: ReadonlySet<string> = new Set([
  ...EN_DECISION_BLOCKERS,
  ...ACCENTED_VI_DECISION_BLOCKERS,
]);

const EN_PLUS_UNACCENTED_VI_DECISION_BLOCKERS: ReadonlySet<string> = new Set([
  ...EN_DECISION_BLOCKERS,
  ...UNACCENTED_VI_DECISION_BLOCKERS,
]);

const CLAUSE_BREAK_TOKENS: ReadonlySet<string> = new Set([
  'nhưng',
  'but',
  'however',
]);

// Unaccented Vietnamese multi-word pricing phrases (used ONLY when quote has no Vietnamese diacritics).
const PRICING_UNACCENTED_VI_PHRASES: readonly string[] = [
  ' bao gia ',
  ' bang gia ',
  ' don gia ',
  ' giam gia ',
  ' muc gia ',
  ' gia ban ',
  ' gia dich vu ',
  ' gia goi ',
  ' gia hop dong ',
  ' chiet khau ',
  ' thanh toan ',
  ' dat coc ',
  ' ngan sach ',
];

// English pricing keywords (always matched on ASCII-folded tokens).
const PRICING_EN_KEYWORDS: readonly string[] = [
  ' price ',
  ' prices ',
  ' pricing ',
  ' quote ',
  ' quotes ',
  ' quoted ',
  ' quotation ',
  ' discount ',
  ' discounts ',
  ' discounted ',
  ' budget ',
  ' budgets ',
  ' deposit ',
  ' deposits ',
];

export interface MeetingMemoryMomentEntry {
  readonly entryKind: 'moment';
  readonly id: string;
  readonly signal: MeetingMemorySignalKind;
  readonly signals: readonly MeetingMemorySignalKind[];
  readonly source: 'highlight' | 'decision_register';
  readonly highlightId: string | null;
  readonly startSeconds: number | null;
  readonly timestampLabel: string | null;
  readonly meetingId: string;
  readonly meetingTitle: string;
  readonly occurredAt: string | null;
  readonly occurredDay: string | null;
  readonly excerpt: string;
  readonly speakerLabel: string | null;
}

export interface MeetingMemoryCommitmentEntry {
  readonly entryKind: 'commitment';
  readonly id: string;
  readonly actionId: string;
  readonly meetingId: string;
  readonly meetingTitle: string;
  readonly occurredAt: string | null;
  readonly occurredDay: string | null;
  readonly text: string;
  readonly owner: string | null;
  readonly dueDate: string | null;
  readonly dueLabel: string | null;
  readonly overdue: boolean;
  readonly assigned: boolean;
  readonly taskStatus: SeriesOpenItem['taskStatus'];
  readonly taskHidden: boolean;
}

export type MeetingMemoryTimelineEntry = MeetingMemoryMomentEntry | MeetingMemoryCommitmentEntry;

export interface MeetingMemoryLatestMeeting {
  readonly meetingId: string;
  readonly title: string;
  readonly startedAt: string | null;
}

export interface MeetingMemoryCounts {
  readonly linkedMeetings: number;
  readonly linkedDecisionsCount: number;
  readonly openCommitments: number;
  readonly loadedOpenCommitments: number;
  readonly overdueCommitments: number;
  readonly pricing: number;
  readonly risk: number;
  readonly decision: number;
  readonly all: number;
}

export interface MeetingMemoryTimelineModel {
  readonly counts: MeetingMemoryCounts;
  readonly entries: readonly MeetingMemoryTimelineEntry[];
  readonly latestMeetings: readonly MeetingMemoryLatestMeeting[];
  readonly highlightReelTruncated: boolean;
  readonly decisionsHasMore: boolean;
  readonly openActionsHasMore: boolean;
  readonly todayVietnam: string;
}

export interface BuildMeetingMemoryTimelineInput {
  readonly meetings: readonly CrossMeetingLinkedSummary[];
  readonly members?: readonly RollupOrgMember[] | undefined;
  readonly highlightReel?: HighlightReel | null | undefined;
  readonly openActions?: OpenActionItemsResponse | null | undefined;
  readonly decisionsRegister?: DecisionRegister | null | undefined;
  readonly now?: Date | undefined;
}

export interface MeetingMemoryCopy {
  readonly heading: string;
  readonly kpiMeetings: (count: number) => string;
  readonly kpiOpen: (count: number) => string;
  readonly kpiOverdue: (count: number) => string;
  readonly kpiSignal: Readonly<Record<MeetingMemorySignalKind, (count: number) => string>>;
  readonly filterGroupLabel: string;
  readonly filters: Readonly<Record<MeetingMemoryFilter, string>>;
  readonly signalBadge: Readonly<Record<MeetingMemorySignalKind, string>>;
  readonly commitmentBadge: string;
  readonly overdueBadge: string;
  readonly unassignedBadge: string;
  readonly taskHiddenBadge: string;
  readonly ownerPrefix: string;
  readonly duePrefix: string;
  readonly jumpSummaryLabel: string;
  readonly jumpTimestampAria: (timestamp: string, meetingTitle: string) => string;
  readonly jumpSummaryAria: (meetingTitle: string) => string;
  readonly untitledMeeting: string;
  readonly loading: string;
  readonly emptyAll: string;
  readonly emptyFilter: Readonly<Record<Exclude<MeetingMemoryFilter, 'all'>, string>>;
  readonly linkedDecisionsPointer: (count: number) => string;
  readonly truncatedNotice: string;
  readonly decisionsTruncatedNotice: string;
  readonly openActionsTruncatedNotice: string;
  readonly errorLinks: string;
  readonly retryLabel: string;
  readonly errorFull: string;
  readonly errorPartial: string;
  readonly showMore: (remaining: number) => string;
  readonly showLess: string;
  readonly footerMeetingsLabel: string;
  readonly openReelLabel: string;
}

export const MEETING_MEMORY_COPY: Readonly<Record<MeetingMemoryLocale, MeetingMemoryCopy>> = {
  vi: {
    heading: 'Ký ức cuộc họp & Tín hiệu giá / rủi ro',
    kpiMeetings: (count) => `${count} cuộc họp`,
    kpiOpen: (count) => `${count} cam kết mở`,
    kpiOverdue: (count) => `${count} quá hạn`,
    kpiSignal: {
      pricing: (count) => `Giá: ${count}`,
      risk: (count) => `Rủi ro: ${count}`,
      decision: (count) => `Quyết định: ${count}`,
    },
    filterGroupLabel: 'Lọc dòng thời gian ký ức cuộc họp',
    filters: {
      all: 'Tất cả',
      pricing: 'Giá',
      risk: 'Rủi ro',
      decision: 'Quyết định',
      open: 'Cam kết mở',
    },
    signalBadge: {
      pricing: 'Giá / Báo giá',
      risk: 'Rủi ro / Trở ngại',
      decision: 'Quyết định',
    },
    commitmentBadge: 'Cam kết mở',
    overdueBadge: 'Quá hạn',
    unassignedBadge: 'Chưa giao',
    taskHiddenBadge: 'Việc hạn chế quyền xem',
    ownerPrefix: 'Phụ trách:',
    duePrefix: 'Hạn:',
    jumpSummaryLabel: 'Xem tóm tắt',
    jumpTimestampAria: (timestamp, meetingTitle) => `[${timestamp}] Mở đoạn trong cuộc họp ${meetingTitle}`,
    jumpSummaryAria: (meetingTitle) => `Xem tóm tắt: ${meetingTitle}`,
    untitledMeeting: 'Cuộc họp',
    loading: 'Đang tải ký ức cuộc họp...',
    emptyAll: 'Chưa có tín hiệu giá, rủi ro, quyết định hoặc cam kết mở nào từ các cuộc họp đã liên kết.',
    emptyFilter: {
      pricing: 'Chưa có đoạn nổi bật nào liên quan tới giá hoặc báo giá.',
      risk: 'Chưa ghi nhận tín hiệu rủi ro hoặc trở ngại nào.',
      decision: 'Chưa có quyết định nào được ghi nhận.',
      open: 'Không có cam kết mở nào cần theo sát.',
    },
    linkedDecisionsPointer: (count) =>
      `Có ${count} quyết định đã công bố trong các cuộc họp bên dưới (chưa có đoạn nổi bật đánh dấu). Mở từng cuộc họp để xem chi tiết.`,
    truncatedNotice: 'Chỉ phân tích các đoạn nổi bật gần nhất; mở Tuyển tập nổi bật để xem đầy đủ.',
    decisionsTruncatedNotice: 'Hiển thị các quyết định gần nhất; mở từng cuộc họp bên dưới để xem thêm.',
    openActionsTruncatedNotice: 'Hiển thị các cam kết mở gần nhất; mở từng cuộc họp bên dưới để xem thêm.',
    errorLinks: 'Không thể tải danh sách cuộc họp liên kết lúc này. Vui lòng thử lại.',
    retryLabel: 'Thử lại',
    errorFull: 'Không thể tải ký ức cuộc họp lúc này. Vui lòng thử lại sau hoặc mở trực tiếp cuộc họp bên dưới.',
    errorPartial: 'Một phần dữ liệu ký ức cuộc họp tạm thời chưa tải được.',
    showMore: (remaining) => `Xem thêm (${remaining})`,
    showLess: 'Thu gọn',
    footerMeetingsLabel: 'Cuộc họp gần nhất',
    openReelLabel: 'Tuyển tập nổi bật',
  },
  en: {
    heading: 'Meeting memory & pricing/risk timeline',
    kpiMeetings: (count) => (count === 1 ? '1 meeting' : `${count} meetings`),
    kpiOpen: (count) => (count === 1 ? '1 open commitment' : `${count} open commitments`),
    kpiOverdue: (count) => `${count} overdue`,
    kpiSignal: {
      pricing: (count) => `Pricing: ${count}`,
      risk: (count) => `Risk: ${count}`,
      decision: (count) => `Decisions: ${count}`,
    },
    filterGroupLabel: 'Filter meeting memory timeline',
    filters: {
      all: 'All',
      pricing: 'Pricing',
      risk: 'Risk',
      decision: 'Decisions',
      open: 'Open commitments',
    },
    signalBadge: {
      pricing: 'Pricing / Quote',
      risk: 'Risk / Blocker',
      decision: 'Decision',
    },
    commitmentBadge: 'Open commitment',
    overdueBadge: 'Overdue',
    unassignedBadge: 'Unassigned',
    taskHiddenBadge: 'Restricted task',
    ownerPrefix: 'Owner:',
    duePrefix: 'Due:',
    jumpSummaryLabel: 'View summary',
    jumpTimestampAria: (timestamp, meetingTitle) => `[${timestamp}] Jump in meeting ${meetingTitle}`,
    jumpSummaryAria: (meetingTitle) => `View summary: ${meetingTitle}`,
    untitledMeeting: 'Meeting',
    loading: 'Loading meeting memory...',
    emptyAll: 'No pricing, risk, decision signals, or open commitments from linked meetings yet.',
    emptyFilter: {
      pricing: 'No pricing or quote moments detected yet.',
      risk: 'No risk or objection moments detected yet.',
      decision: 'No decisions recorded yet.',
      open: 'No open commitments remaining.',
    },
    linkedDecisionsPointer: (count) =>
      `${count} published decision(s) exist in the linked meetings below (none marked as highlights). Open a meeting below to inspect.`,
    truncatedNotice: 'Showing signals from the latest highlights only; open Highlight reel to view all.',
    decisionsTruncatedNotice: 'Showing the latest decisions; open individual meetings below for more.',
    openActionsTruncatedNotice: 'Showing the latest open commitments; open individual meetings below for more.',
    errorLinks: 'Unable to load linked meetings right now. Please try again.',
    retryLabel: 'Retry',
    errorFull: 'Unable to load meeting memory right now. Try again later or open a linked meeting below.',
    errorPartial: 'Some meeting memory data could not be loaded right now.',
    showMore: (remaining) => `Show more (${remaining})`,
    showLess: 'Show less',
    footerMeetingsLabel: 'Latest meetings',
    openReelLabel: 'Highlight reel',
  },
};

export function resolveMeetingMemoryLocale(rawLocale: string | null | undefined): MeetingMemoryLocale {
  return typeof rawLocale === 'string' && EN_LOCALE_RE.test(rawLocale.trim()) ? 'en' : 'vi';
}

export function getMeetingMemoryCopy(locale: MeetingMemoryLocale): MeetingMemoryCopy {
  return MEETING_MEMORY_COPY[locale];
}

/** Fail-closed role allowlist: permits owner, admin, member; rejects viewer and missing/unknown roles. */
export function canReadMeetingMemory(orgRole: string | null | undefined): boolean {
  return typeof orgRole === 'string' && MEETING_MEMORY_ALLOWED_ROLES.has(orgRole.trim());
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUuid(raw: unknown): raw is string {
  return typeof raw === 'string' && UUID_RE.test(raw.trim());
}

function sanitizeSafeLabel(raw: string | null | undefined, maxChars: number): string | null {
  const cleaned = sanitizeRollupText(raw, maxChars);
  if (cleaned === '' || UUID_RE.test(cleaned)) return null;
  return cleaned;
}

function sanitizeQuoteExcerpt(raw: string | null | undefined, maxChars = QUOTE_MAX_CHARS): string {
  const full = sanitizeRollupText(raw);
  if (full === '' || UUID_RE.test(full)) return '';
  if (full.length <= maxChars) return full;
  const sliced = sanitizeRollupText(full, Math.max(1, maxChars - 3));
  return sliced !== '' ? `${sliced}...` : '';
}

function parseTimestampMs(raw: string | null | undefined): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const normalized = trimmed.replace(/(\.\d{3})\d+/, '$1');
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Linear-time O(n) ReDoS-free Vietnamese accent-folding tokenizer.
 * Normalizes NFD, strips combining marks (U+0300..U+036F), maps đ/Đ to d,
 * lowercases ASCII, and emits single-space-padded alphanumeric tokens.
 */
export function foldVietnameseForMatch(raw: string | null | undefined): string {
  if (typeof raw !== 'string' || raw === '') return '';
  const nfd = raw.normalize('NFD');
  let out = ' ';
  let prevSpace = true;
  for (let i = 0; i < nfd.length; i += 1) {
    const code = nfd.charCodeAt(i);
    if (code >= 0x0300 && code <= 0x036f) continue;
    if (code === 0x0111 || code === 0x0110) {
      out += 'd';
      prevSpace = false;
      continue;
    }
    const chCode = code >= 0x41 && code <= 0x5a ? code + 32 : code;
    const isAsciiAlnum =
      (chCode >= 0x61 && chCode <= 0x7a) ||
      (chCode >= 0x30 && chCode <= 0x39);
    if (isAsciiAlnum) {
      out += String.fromCharCode(chCode);
      prevSpace = false;
    } else if (!prevSpace) {
      out += ' ';
      prevSpace = true;
    }
  }
  if (!prevSpace) out += ' ';
  return out === ' ' ? '' : out;
}

/** Formats playback seconds as zero-padded `mm:ss` (or `h:mm:ss` when >= 1 hour). */
export function formatMemoryTimestamp(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? Math.min(HIGHLIGHT_SECOND_MAX, Math.floor(seconds)) : 0;
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${two(m)}:${two(s)}`;
}

/**
 * Linear-time O(n) NFC-lowercased tokenizer preserving Vietnamese diacritics for precise
 * single-syllable matching without regex backtracking.
 */
function tokenizeNfcLower(raw: string | null | undefined): string {
  if (typeof raw !== 'string' || raw === '') return '';
  const nfc = raw.normalize('NFC').toLowerCase();
  let out = ' ';
  let prevSpace = true;
  for (let i = 0; i < nfc.length; i += 1) {
    const ch = nfc[i]!;
    const code = nfc.charCodeAt(i);
    const isAsciiAlnum =
      (code >= 0x61 && code <= 0x7a) ||
      (code >= 0x30 && code <= 0x39);
    const isVietnameseLetter =
      (code >= 0x00c0 && code <= 0x024f) ||
      (code >= 0x1e00 && code <= 0x1eff);
    if (isAsciiAlnum || isVietnameseLetter) {
      out += ch;
      prevSpace = false;
    } else if (!prevSpace) {
      out += ' ';
      prevSpace = true;
    }
  }
  if (!prevSpace) out += ' ';
  return out === ' ' ? '' : out;
}

function hasAnyKeyword(paddedText: string, keywords: readonly string[]): boolean {
  if (paddedText === '') return false;
  for (let i = 0; i < keywords.length; i += 1) {
    if (paddedText.includes(keywords[i]!)) return true;
  }
  return false;
}

function stripExcludedPhrases(paddedText: string, exclusions: readonly string[]): string {
  let cleaned = paddedText;
  for (let i = 0; i < exclusions.length; i += 1) {
    const phrase = exclusions[i]!;
    let next = cleaned.replaceAll(phrase, ' ');
    while (next !== cleaned) {
      cleaned = next;
      next = cleaned.replaceAll(phrase, ' ');
    }
  }
  return cleaned;
}

function hasVietnameseDiacritics(raw: string): boolean {
  const nfc = raw.normalize('NFC');
  for (let i = 0; i < nfc.length; i += 1) {
    const code = nfc.charCodeAt(i);
    if ((code >= 0x00c0 && code <= 0x024f) || (code >= 0x1e00 && code <= 0x1eff)) {
      return true;
    }
  }
  return false;
}

function isClauseBoundaryChar(code: number): boolean {
  return (
    code === 0x2c || // ,
    code === 0x2e || // .
    code === 0x3b || // ;
    code === 0x3a || // :
    code === 0x21 || // !
    code === 0x3f || // ?
    code === 0x28 || // (
    code === 0x29 || // )
    code === 0x2f || // /
    code === 0x0a || // \n
    code === 0x0d    // \r
  );
}

interface ParsedClause {
  readonly tokens: readonly string[];
  readonly isQuestion: boolean;
}

/**
 * Splits a string into clause token arrays in linear O(n) time, respecting punctuation
 * boundaries (recording whether a clause ended with `?`) and unambiguous contrastive
 * conjunctions (`nhưng`, `but`, `however`).
 */
function splitClausesIntoTokens(raw: string, foldAscii: boolean): ParsedClause[] {
  const source = foldAscii ? raw.normalize('NFD') : raw.normalize('NFC').toLowerCase();
  const clauses: ParsedClause[] = [];
  let currentClause: string[] = [];
  let token = '';

  const flushToken = () => {
    if (token === '') return;
    if (CLAUSE_BREAK_TOKENS.has(token)) {
      if (currentClause.length > 0) {
        clauses.push({ tokens: currentClause, isQuestion: false });
        currentClause = [];
      }
    } else {
      currentClause.push(token);
    }
    token = '';
  };

  const flushClause = (isQuestion: boolean) => {
    flushToken();
    if (currentClause.length > 0) {
      clauses.push({ tokens: currentClause, isQuestion });
      currentClause = [];
    }
  };

  for (let i = 0; i < source.length; i += 1) {
    const code = source.charCodeAt(i);
    if (foldAscii) {
      if (code >= 0x0300 && code <= 0x036f) continue;
      if (code === 0x0111 || code === 0x0110) {
        token += 'd';
        continue;
      }
      const chCode = code >= 0x41 && code <= 0x5a ? code + 32 : code;
      const isAsciiAlnum =
        (chCode >= 0x61 && chCode <= 0x7a) ||
        (chCode >= 0x30 && chCode <= 0x39);
      if (isAsciiAlnum) {
        token += String.fromCharCode(chCode);
      } else if (isClauseBoundaryChar(code)) {
        flushClause(code === 0x3f);
      } else {
        flushToken();
      }
    } else {
      const isWordChar =
        (code >= 0x61 && code <= 0x7a) ||
        (code >= 0x30 && code <= 0x39) ||
        (code >= 0x00c0 && code <= 0x024f) ||
        (code >= 0x1e00 && code <= 0x1eff);
      if (isWordChar) {
        token += source[i]!;
      } else if (isClauseBoundaryChar(code)) {
        flushClause(code === 0x3f);
      } else {
        flushToken();
      }
    }
  }
  flushClause(false);
  return clauses;
}

function isNegatedInWindow(
  tokens: readonly string[],
  matchStart: number,
  negators: ReadonlySet<string>,
  options: {
    readonly allowContractionT: boolean;
    readonly scanClauseStart?: boolean | undefined;
    readonly blockUnaccentedPendingPairs?: boolean | undefined;
  },
): boolean {
  const windowStart = options.scanClauseStart ? 0 : Math.max(0, matchStart - NEGATION_WINDOW);
  for (let idx = windowStart; idx < matchStart; idx += 1) {
    const tok = tokens[idx]!;
    if (negators.has(tok)) return true;
    // Matches English contractions split at apostrophe (e.g. "haven't" -> ["haven", "t"], "can't" -> ["can", "t"]).
    if (
      options.allowContractionT &&
      tok === 't' &&
      idx > 0 &&
      tokens[idx - 1]!.endsWith('n')
    ) {
      return true;
    }
    // Unaccented pending-approval markers ("dang cho ...", "dang doi ...") anywhere earlier in the clause.
    if (
      options.blockUnaccentedPendingPairs &&
      tok === 'dang' &&
      idx + 1 < matchStart &&
      (tokens[idx + 1] === 'cho' || tokens[idx + 1] === 'doi')
    ) {
      return true;
    }
  }
  return false;
}

function hasPositivePhraseInClauses(
  clauses: readonly ParsedClause[],
  phrases: readonly (readonly string[])[],
  negators: ReadonlySet<string>,
  options: {
    readonly allowContractionT: boolean;
    readonly scanClauseStart?: boolean | undefined;
    readonly ignoreWhenFollowedByNhat?: boolean | undefined;
    readonly blockPendingBeforePheDuyet?: boolean | undefined;
    readonly blockUnaccentedPendingPairs?: boolean | undefined;
    readonly skipQuestions?: boolean | undefined;
    readonly viQuestionEndings?: ReadonlySet<string> | undefined;
  },
): boolean {
  for (let c = 0; c < clauses.length; c += 1) {
    const clause = clauses[c]!;
    const tokens = clause.tokens;
    if (options.skipQuestions) {
      if (clause.isQuestion) continue;
      if (
        options.viQuestionEndings &&
        tokens.length > 0 &&
        options.viQuestionEndings.has(tokens[tokens.length - 1]!)
      ) {
        continue;
      }
    }
    for (let i = 0; i < tokens.length; i += 1) {
      for (let p = 0; p < phrases.length; p += 1) {
        const phrase = phrases[p]!;
        if (i + phrase.length > tokens.length) continue;
        let matched = true;
        for (let k = 0; k < phrase.length; k += 1) {
          if (tokens[i + k] !== phrase[k]) {
            matched = false;
            break;
          }
        }
        if (!matched) continue;
        // Skip ordinary deadline wording ("chậm nhất", "trễ nhất").
        if (
          options.ignoreWhenFollowedByNhat &&
          phrase.length === 1 &&
          (phrase[0] === 'chậm' || phrase[0] === 'trễ') &&
          tokens[i + 1] === 'nhất'
        ) {
          continue;
        }
        // Skip unaccented "cho phe duyet" / "doi phe duyet" (waiting for approval).
        if (
          options.blockPendingBeforePheDuyet &&
          phrase.length === 2 &&
          phrase[0] === 'phe' &&
          phrase[1] === 'duyet' &&
          i > 0 &&
          (tokens[i - 1] === 'cho' || tokens[i - 1] === 'doi')
        ) {
          continue;
        }
        if (!isNegatedInWindow(tokens, i, negators, options)) {
          return true;
        }
      }
    }
  }
  return false;
}

/** Returns all matched signals for a quote in priority order (`risk`, `pricing`, `decision`). */
export function matchHighlightSignals(quote: string | null | undefined): readonly MeetingMemorySignalKind[] {
  if (typeof quote !== 'string' || quote === '') return [];
  const folded = foldVietnameseForMatch(quote);
  if (folded === '') return [];

  const accentedMode = hasVietnameseDiacritics(quote);
  const accented = accentedMode ? tokenizeNfcLower(quote) : '';
  const pricingAccented = accentedMode
    ? stripExcludedPhrases(accented, PRICING_ACCENTED_EXCLUSIONS)
    : '';

  const asciiClauses = splitClausesIntoTokens(quote, true);
  const accentedClauses = accentedMode ? splitClausesIntoTokens(quote, false) : [];
  // Run English matchers on NFC clauses in accented mode so Vietnamese words like "nó"/"nợ"
  // do not fold into English negator "no".
  const enClauses = accentedMode ? accentedClauses : asciiClauses;
  const questionEndings = accentedMode
    ? ACCENTED_VI_QUESTION_ENDINGS
    : UNACCENTED_VI_QUESTION_ENDINGS;

  const out: MeetingMemorySignalKind[] = [];

  const matchesRiskEn = hasPositivePhraseInClauses(
    enClauses,
    RISK_EN_TOKEN_PHRASES,
    accentedMode ? EN_PLUS_ACCENTED_VI_NEGATORS : EN_PLUS_UNACCENTED_VI_NEGATORS,
    { allowContractionT: true },
  );
  const matchesRiskVi = accentedMode
    ? hasPositivePhraseInClauses(
        accentedClauses,
        RISK_ACCENTED_TOKEN_PHRASES,
        ACCENTED_VI_NEGATORS,
        { allowContractionT: false, ignoreWhenFollowedByNhat: true },
      )
    : hasPositivePhraseInClauses(
        asciiClauses,
        RISK_UNACCENTED_VI_TOKEN_PHRASES,
        UNACCENTED_VI_NEGATORS,
        { allowContractionT: false },
      );
  if (matchesRiskEn || matchesRiskVi) out.push('risk');

  const matchesPricing =
    hasAnyKeyword(accentedMode ? accented : folded, PRICING_EN_KEYWORDS) ||
    (accentedMode
      ? hasAnyKeyword(pricingAccented, PRICING_ACCENTED_PHRASES)
      : hasAnyKeyword(folded, PRICING_UNACCENTED_VI_PHRASES));
  if (matchesPricing) out.push('pricing');

  const matchesDecisionEn = hasPositivePhraseInClauses(
    enClauses,
    DECISION_EN_TOKEN_PHRASES,
    accentedMode ? EN_PLUS_ACCENTED_VI_DECISION_BLOCKERS : EN_PLUS_UNACCENTED_VI_DECISION_BLOCKERS,
    {
      allowContractionT: true,
      scanClauseStart: true,
      blockUnaccentedPendingPairs: !accentedMode,
      skipQuestions: true,
      viQuestionEndings: questionEndings,
    },
  );
  const matchesDecisionVi = accentedMode
    ? hasPositivePhraseInClauses(
        accentedClauses,
        DECISION_ACCENTED_TOKEN_PHRASES,
        ACCENTED_VI_DECISION_BLOCKERS,
        {
          allowContractionT: false,
          scanClauseStart: true,
          skipQuestions: true,
          viQuestionEndings: ACCENTED_VI_QUESTION_ENDINGS,
        },
      )
    : hasPositivePhraseInClauses(
        asciiClauses,
        DECISION_UNACCENTED_VI_TOKEN_PHRASES,
        UNACCENTED_VI_DECISION_BLOCKERS,
        {
          allowContractionT: false,
          scanClauseStart: true,
          blockPendingBeforePheDuyet: true,
          blockUnaccentedPendingPairs: true,
          skipQuestions: true,
          viQuestionEndings: UNACCENTED_VI_QUESTION_ENDINGS,
        },
      );
  if (matchesDecisionEn || matchesDecisionVi) out.push('decision');

  return out;
}

/** Classifies a quote into its primary deterministic signal (`risk` > `pricing` > `decision`), or null. */
export function classifyHighlightSignal(quote: string | null | undefined): MeetingMemorySignalKind | null {
  const matched = matchHighlightSignals(quote);
  return matched[0] ?? null;
}

/**
 * Deterministic overdue check against Vietnam UTC+7 calendar day (YYYY-MM-DD).
 * When a valid ISO calendar `dueDate` is present, compares strictly (`dueDate < todayVietnam`);
 * otherwise falls back to the server-computed boolean flag.
 */
export function isCommitmentOverdueVietnam(
  dueDate: string | null | undefined,
  now?: Date | undefined,
  serverFallback = false,
): boolean {
  const validDue = validateIsoCalendarDay(dueDate);
  const todayVn = toVietnamCalendarDay(now ?? new Date());
  if (validDue !== null && todayVn !== null) {
    return validDue < todayVn;
  }
  return Boolean(serverFallback);
}

/** Deduplicates linked meetings and returns up to `limit` newest-first meetings without raw UUID titles. */
export function selectLatestLinkedMeetings(
  meetings: readonly CrossMeetingLinkedSummary[],
  limit = MEETING_MEMORY_LATEST_MEETINGS_LIMIT,
  untitledFallback = '',
): readonly MeetingMemoryLatestMeeting[] {
  if (!Array.isArray(meetings) || meetings.length === 0 || limit <= 0) return [];
  const seen = new Set<string>();
  const valid: Array<{ meeting: MeetingMemoryLatestMeeting; ms: number | null; index: number }> = [];

  for (let i = 0; i < meetings.length; i += 1) {
    const raw = meetings[i];
    if (!raw || !isUuid(raw.meetingId)) continue;
    const id = raw.meetingId.trim().toLowerCase();
    if (seen.has(id)) continue;
    seen.add(id);
    const title = sanitizeSafeLabel(raw.title, TITLE_MAX_CHARS) ?? untitledFallback;
    const startedAt =
      typeof raw.startedAt === 'string' && raw.startedAt.trim() !== '' ? raw.startedAt.trim() : null;
    valid.push({
      meeting: { meetingId: id, title, startedAt },
      ms: parseTimestampMs(startedAt),
      index: i,
    });
  }

  // Strict weak order: dated meetings newest-first, undated meetings after in server order.
  valid.sort((a, b) => {
    if (a.ms !== null && b.ms !== null && a.ms !== b.ms) return b.ms - a.ms;
    if (a.ms !== null && b.ms === null) return -1;
    if (a.ms === null && b.ms !== null) return 1;
    return a.index - b.index;
  });

  return valid.slice(0, limit).map((item) => item.meeting);
}

function normalizeDedupText(text: string): string {
  return text.toLowerCase().replace(WHITESPACE_RUN_RE, ' ').trim();
}

function signalSortRank(entry: MeetingMemoryTimelineEntry): number {
  if (entry.entryKind === 'commitment') return entry.overdue ? 0 : 4;
  if (entry.signal === 'risk') return 1;
  if (entry.signal === 'pricing') return 2;
  return 3;
}

/**
 * Produces a compact excerpt (<= `maxChars`) guaranteed to keep the matched `signal` visible
 * when a long quote (> `maxChars`, up to 500 chars) matches past the truncation boundary.
 */
function sanitizeQuoteExcerptForSignal(
  raw: string | null | undefined,
  signal: MeetingMemorySignalKind,
  maxChars = QUOTE_MAX_CHARS,
): string {
  const full = sanitizeRollupText(raw);
  if (full === '' || UUID_RE.test(full)) return '';
  if (full.length <= maxChars) return full;

  const prefix = sanitizeQuoteExcerpt(full, maxChars);
  if (prefix !== '' && matchHighlightSignals(prefix).includes(signal)) {
    return prefix;
  }

  const bodyBudget = Math.max(16, maxChars - 6);
  let clauseStart = 0;
  let matchedOffset = -1;
  for (let i = 0; i <= full.length; i += 1) {
    const atEnd = i === full.length;
    if (!atEnd && !isClauseBoundaryChar(full.charCodeAt(i))) continue;
    const slice = full.slice(clauseStart, i).trim();
    if (slice !== '' && matchHighlightSignals(slice).includes(signal)) {
      matchedOffset = clauseStart;
      break;
    }
    clauseStart = i + 1;
  }

  // If the matched clause itself is wider than bodyBudget (or quote is unpunctuated),
  // slide overlapping half-window slices to locate where the matched signal actually sits.
  const windowFitsMatch =
    matchedOffset > 0 &&
    matchHighlightSignals(full.slice(matchedOffset, Math.min(full.length, matchedOffset + bodyBudget))).includes(
      signal,
    );
  if (!windowFitsMatch) {
    const step = Math.max(16, Math.floor(bodyBudget / 2));
    const searchStart = Math.max(step, matchedOffset > 0 ? matchedOffset + step : step);
    for (let pos = searchStart; pos < full.length; pos += step) {
      const candidate = full.slice(pos, Math.min(full.length, pos + bodyBudget));
      if (matchHighlightSignals(candidate).includes(signal)) {
        matchedOffset = pos;
        break;
      }
    }
  }

  if (matchedOffset <= 0) return prefix;

  let start = matchedOffset;
  if (start > 0 && full.charCodeAt(start - 1) !== 0x20) {
    const nextSpace = full.indexOf(' ', start);
    if (nextSpace !== -1 && nextSpace < full.length - 1) {
      const shifted = full.slice(nextSpace + 1, Math.min(full.length, nextSpace + 1 + bodyBudget));
      if (matchHighlightSignals(shifted).includes(signal)) {
        start = nextSpace + 1;
      }
    }
  }
  while (start < full.length && full.charCodeAt(start) === 0x20) {
    start += 1;
  }

  const end = Math.min(full.length, start + bodyBudget);
  let slice = sanitizeRollupText(full.slice(start, end));
  if (end < full.length && full.charCodeAt(end) !== 0x20) {
    const lastSpace = slice.lastIndexOf(' ');
    if (lastSpace > Math.floor(bodyBudget / 2)) {
      const trimmedEnd = sanitizeRollupText(slice.slice(0, lastSpace));
      if (matchHighlightSignals(trimmedEnd).includes(signal)) {
        slice = trimmedEnd;
      }
    }
  }
  if (slice === '') return prefix;
  const lead = start > 0 ? '...' : '';
  const tail = end < full.length ? '...' : '';
  return `${lead}${slice}${tail}`;
}

/** Builds the deterministic Meeting Memory & Risk/Pricing Timeline model from loaded queries. */
export function buildMeetingMemoryTimeline(
  input: BuildMeetingMemoryTimelineInput,
): MeetingMemoryTimelineModel {
  const effectiveNow = input.now ?? new Date();
  const todayVietnam = toVietnamCalendarDay(effectiveNow) ?? '';

  const linkedIds = new Set<string>();
  const meetingTitleById = new Map<string, string>();
  const meetingHeldAtById = new Map<string, string>();
  let linkedDecisionsCount = 0;
  if (Array.isArray(input.meetings)) {
    for (const m of input.meetings) {
      if (!m || !isUuid(m.meetingId)) continue;
      const id = m.meetingId.trim().toLowerCase();
      if (!linkedIds.has(id)) {
        linkedIds.add(id);
        if (typeof m.decisions === 'number' && Number.isFinite(m.decisions) && m.decisions > 0) {
          linkedDecisionsCount += Math.floor(m.decisions);
        }
      }
      const safeTitle = sanitizeSafeLabel(m.title, TITLE_MAX_CHARS);
      if (safeTitle !== null && !meetingTitleById.has(id)) {
        meetingTitleById.set(id, safeTitle);
      }
      if (typeof m.startedAt === 'string' && m.startedAt.trim() !== '' && !meetingHeldAtById.has(id)) {
        meetingHeldAtById.set(id, m.startedAt.trim());
      }
    }
  }

  // Fallback heldAt timestamps (coalesce(started_at, created_at) from decisions/open actions) so
  // highlights from a meeting with null started_at sort alongside its commitments instead of last.
  if (isPlainRecord(input.decisionsRegister) && Array.isArray(input.decisionsRegister.rows)) {
    for (const rawRow of input.decisionsRegister.rows as readonly unknown[]) {
      if (!isPlainRecord(rawRow) || !isUuid(rawRow.meetingId)) continue;
      const id = rawRow.meetingId.trim().toLowerCase();
      if (typeof rawRow.heldAt === 'string' && rawRow.heldAt.trim() !== '' && !meetingHeldAtById.has(id)) {
        meetingHeldAtById.set(id, rawRow.heldAt.trim());
      }
    }
  }
  if (isPlainRecord(input.openActions) && Array.isArray(input.openActions.rows)) {
    for (const rawRow of input.openActions.rows as readonly unknown[]) {
      if (!isPlainRecord(rawRow) || !isUuid(rawRow.meetingId)) continue;
      const id = rawRow.meetingId.trim().toLowerCase();
      if (typeof rawRow.heldAt === 'string' && rawRow.heldAt.trim() !== '' && !meetingHeldAtById.has(id)) {
        meetingHeldAtById.set(id, rawRow.heldAt.trim());
      }
    }
  }

  const latestMeetings = selectLatestLinkedMeetings(
    Array.isArray(input.meetings) ? input.meetings : [],
    MEETING_MEMORY_LATEST_MEETINGS_LIMIT,
  );

  // 1. Classified highlight moments (with 1-click [mm:ss] audio jump).
  const momentEntries: MeetingMemoryMomentEntry[] = [];
  const seenHighlightIds = new Set<string>();
  const decisionDedupKeys = new Set<string>();

  if (isPlainRecord(input.highlightReel) && Array.isArray(input.highlightReel.items)) {
    for (const rawItem of input.highlightReel.items as readonly unknown[]) {
      if (!isPlainRecord(rawItem)) continue;
      const item = rawItem as HighlightReelItem;
      if (!isUuid(item.highlightId) || !isUuid(item.meetingId)) continue;
      const highlightId = item.highlightId.trim().toLowerCase();
      if (seenHighlightIds.has(highlightId)) continue;
      seenHighlightIds.add(highlightId);

      const fullQuote = sanitizeRollupText(item.quote);
      if (fullQuote === '' || UUID_RE.test(fullQuote)) continue;

      const signals = matchHighlightSignals(fullQuote);
      const signal = signals[0] ?? null;
      if (signal === null) continue;

      const excerpt = sanitizeQuoteExcerptForSignal(fullQuote, signal, QUOTE_MAX_CHARS);
      if (excerpt === '') continue;

      const rawStart = item.startSeconds;
      const startSeconds =
        typeof rawStart === 'number' && Number.isFinite(rawStart) && rawStart >= 0
          ? Math.min(HIGHLIGHT_SECOND_MAX, Math.floor(rawStart))
          : 0;
      const meetingId = item.meetingId.trim().toLowerCase();
      const meetingTitle =
        sanitizeSafeLabel(item.meetingTitle, TITLE_MAX_CHARS) ?? meetingTitleById.get(meetingId) ?? '';
      const occurredAt =
        typeof item.meetingStartedAt === 'string' && item.meetingStartedAt.trim() !== ''
          ? item.meetingStartedAt.trim()
          : (meetingHeldAtById.get(meetingId) ?? null);
      const occurredDay = toVietnamCalendarDay(occurredAt);
      const speakerLabel = sanitizeSafeLabel(item.speakerLabel, SPEAKER_MAX_CHARS);

      if (signals.includes('decision')) {
        decisionDedupKeys.add(`${meetingId}\u0000${normalizeDedupText(fullQuote)}`);
      }

      momentEntries.push({
        entryKind: 'moment',
        id: `hl:${highlightId}`,
        signal,
        signals,
        source: 'highlight',
        highlightId,
        startSeconds,
        timestampLabel: formatMemoryTimestamp(startSeconds),
        meetingId,
        meetingTitle,
        occurredAt,
        occurredDay,
        excerpt,
        speakerLabel,
      });
    }
  }

  // 2. Published decisions from meetings.decisions.list (ADR-0047: published only, never drafts).
  if (isPlainRecord(input.decisionsRegister) && Array.isArray(input.decisionsRegister.rows)) {
    for (const rawRow of input.decisionsRegister.rows as readonly unknown[]) {
      if (!isPlainRecord(rawRow)) continue;
      if (rawRow.stage === 'draft') continue;
      const row = rawRow as DecisionRegisterRow;
      if (!isUuid(row.meetingId)) continue;
      const meetingId = row.meetingId.trim().toLowerCase();
      const fullText = sanitizeRollupText(row.text);
      if (fullText === '' || UUID_RE.test(fullText)) continue;

      const dedupKey = `${meetingId}\u0000${normalizeDedupText(fullText)}`;
      if (decisionDedupKeys.has(dedupKey)) continue;
      decisionDedupKeys.add(dedupKey);

      const excerpt = sanitizeQuoteExcerpt(fullText, QUOTE_MAX_CHARS);
      if (excerpt === '') continue;

      const position =
        typeof row.position === 'number' && Number.isInteger(row.position) && row.position >= 1
          ? row.position
          : momentEntries.length + 1;
      const meetingTitle =
        sanitizeSafeLabel(row.meetingTitle, TITLE_MAX_CHARS) ?? meetingTitleById.get(meetingId) ?? '';
      const occurredAt =
        typeof row.heldAt === 'string' && row.heldAt.trim() !== '' ? row.heldAt.trim() : null;
      const occurredDay = validateIsoCalendarDay(row.heldOn) ?? toVietnamCalendarDay(occurredAt);

      momentEntries.push({
        entryKind: 'moment',
        id: `dec:${meetingId}:${position}`,
        signal: 'decision',
        signals: ['decision'],
        source: 'decision_register',
        highlightId: null,
        startSeconds: null,
        timestampLabel: null,
        meetingId,
        meetingTitle,
        occurredAt,
        occurredDay,
        excerpt,
        speakerLabel: null,
      });
    }
  }

  // 3. Open commitments from meetings.actionItems.openList (Vietnam UTC+7 overdue math).
  const commitmentEntries: MeetingMemoryCommitmentEntry[] = [];
  const seenActionIds = new Set<string>();
  let openTotal = 0;
  let overdueTotal = 0;

  if (isPlainRecord(input.openActions) && Array.isArray(input.openActions.rows)) {
    for (const rawRow of input.openActions.rows as readonly unknown[]) {
      if (!isPlainRecord(rawRow)) continue;
      if (rawRow.stage === 'draft' || rawRow.status === 'dismissed') continue;
      const row = rawRow as OpenActionItemRow;
      if (!isUuid(row.id) || !isUuid(row.meetingId)) continue;
      const actionId = row.id.trim().toLowerCase();
      if (seenActionIds.has(actionId)) continue;
      seenActionIds.add(actionId);

      const text = sanitizeQuoteExcerpt(row.title, QUOTE_MAX_CHARS);
      if (text === '') continue;

      const meetingId = row.meetingId.trim().toLowerCase();
      const meetingTitle =
        sanitizeSafeLabel(row.meetingTitle, TITLE_MAX_CHARS) ?? meetingTitleById.get(meetingId) ?? '';
      const occurredAt =
        typeof row.heldAt === 'string' && row.heldAt.trim() !== '' ? row.heldAt.trim() : null;
      const occurredDay = toVietnamCalendarDay(occurredAt);
      const dueDate = validateIsoCalendarDay(row.whenDate);
      const dueLabel = dueDate ?? sanitizeSafeLabel(row.when, 60);
      const overdue = isCommitmentOverdueVietnam(dueDate, effectiveNow, Boolean(row.overdue));

      const rawOwner = resolveRollupActionOwner(
        {
          who: row.who,
          whoUserId: row.whoUserId,
          assigneeSeat: row.assigneeSeat,
        },
        input.members,
      );
      const owner = sanitizeSafeLabel(rawOwner, SPEAKER_MAX_CHARS);
      const taskStatus =
        typeof row.taskStatus === 'string' && VALID_TASK_STATUSES.has(row.taskStatus)
          ? (row.taskStatus as SeriesOpenItem['taskStatus'])
          : null;

      commitmentEntries.push({
        entryKind: 'commitment',
        id: `act:${actionId}`,
        actionId,
        meetingId,
        meetingTitle,
        occurredAt,
        occurredDay,
        text,
        owner,
        dueDate,
        dueLabel,
        overdue,
        assigned: Boolean(row.assigned),
        taskStatus,
        taskHidden: Boolean(row.taskHidden),
      });
    }

    const computedOverdue = commitmentEntries.filter((c) => c.overdue).length;
    const serverTotal =
      typeof input.openActions.totalOpen === 'number' &&
      Number.isFinite(input.openActions.totalOpen) &&
      input.openActions.totalOpen >= 0
        ? Math.floor(input.openActions.totalOpen)
        : commitmentEntries.length;
    const serverOverdue =
      typeof input.openActions.overdueCount === 'number' &&
      Number.isFinite(input.openActions.overdueCount) &&
      input.openActions.overdueCount >= 0
        ? Math.floor(input.openActions.overdueCount)
        : computedOverdue;

    openTotal = input.openActions.hasMore ? Math.max(serverTotal, commitmentEntries.length) : commitmentEntries.length;
    overdueTotal = input.openActions.hasMore ? Math.max(serverOverdue, computedOverdue) : computedOverdue;
  }

  const entries: MeetingMemoryTimelineEntry[] = [...momentEntries, ...commitmentEntries];
  entries.sort((a, b) => {
    const aOverdue = a.entryKind === 'commitment' && a.overdue;
    const bOverdue = b.entryKind === 'commitment' && b.overdue;
    if (aOverdue !== bOverdue) return aOverdue ? -1 : 1;

    const aMs = parseTimestampMs(a.occurredAt);
    const bMs = parseTimestampMs(b.occurredAt);
    if (aMs !== null && bMs !== null && aMs !== bMs) return bMs - aMs;
    if (aMs !== null && bMs === null) return -1;
    if (aMs === null && bMs !== null) return 1;

    const rankDiff = signalSortRank(a) - signalSortRank(b);
    if (rankDiff !== 0) return rankDiff;

    const aStart = a.entryKind === 'moment' && a.startSeconds !== null ? a.startSeconds : Number.MAX_SAFE_INTEGER;
    const bStart = b.entryKind === 'moment' && b.startSeconds !== null ? b.startSeconds : Number.MAX_SAFE_INTEGER;
    if (aStart !== bStart) return aStart - bStart;

    return a.id.localeCompare(b.id);
  });

  let pricingCount = 0;
  let riskCount = 0;
  let decisionCount = 0;
  for (const m of momentEntries) {
    if (m.signals.includes('pricing')) pricingCount += 1;
    if (m.signals.includes('risk')) riskCount += 1;
    if (m.signals.includes('decision')) decisionCount += 1;
  }

  const highlightReelTruncated =
    isPlainRecord(input.highlightReel) && input.highlightReel.truncated === true;
  const decisionsHasMore =
    isPlainRecord(input.decisionsRegister) && input.decisionsRegister.hasMore === true;
  const openActionsHasMore =
    isPlainRecord(input.openActions) && input.openActions.hasMore === true;

  return {
    counts: {
      linkedMeetings: linkedIds.size,
      linkedDecisionsCount,
      openCommitments: openTotal,
      loadedOpenCommitments: commitmentEntries.length,
      overdueCommitments: overdueTotal,
      pricing: pricingCount,
      risk: riskCount,
      decision: decisionCount,
      all: entries.length,
    },
    entries,
    latestMeetings,
    highlightReelTruncated,
    decisionsHasMore,
    openActionsHasMore,
    todayVietnam,
  };
}

/** Filters built timeline entries according to the active filter pill. */
export function filterMeetingMemoryEntries(
  entries: readonly MeetingMemoryTimelineEntry[],
  filter: MeetingMemoryFilter,
): readonly MeetingMemoryTimelineEntry[] {
  if (filter === 'all') return entries;
  if (filter === 'open') {
    return entries.filter((entry) => entry.entryKind === 'commitment');
  }
  return entries.filter((entry) => entry.entryKind === 'moment' && entry.signals.includes(filter));
}
