// SPDX-License-Identifier: AGPL-3.0-only
// Offline-first smart filter chips, Vietnam-timezone grouping rows, Hermes-safe Vietnamese
// diacritic-folded search, and plain-ASCII payment promise detection for Mobile Meetings (#12576).

import type { Locale } from '../approvals/format.ts';
import type { CachedMeetingsSnapshot } from './cache.ts';
import { isCombiningMarkCodePoint, sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import type {
  DecisionRegisterRow,
  MeetingActionItem,
  MeetingListItem,
  MeetingSearchHit,
  OpenActionItemRow,
} from './model.ts';

export const MOBILE_MEETING_SMART_CHIPS = [
  'all',
  'needs_action',
  'customer_deal',
  'project',
  'unlinked',
  'has_media',
  'processing_error',
  'this_week',
] as const;
export type MobileMeetingSmartChip = (typeof MOBILE_MEETING_SMART_CHIPS)[number];

export const MOBILE_MEETING_GROUP_MODES = ['none', 'date_bucket', 'link_status'] as const;
export type MobileMeetingGroupBy = (typeof MOBILE_MEETING_GROUP_MODES)[number];

export type MobileMeetingListRow =
  | {
      readonly kind: 'header';
      readonly key: string;
      readonly id: string;
      readonly title: string;
      readonly count: number;
    }
  | {
      readonly kind: 'meeting';
      readonly key: string;
      readonly id: string;
      readonly item: MeetingListItem;
    };

export const MOBILE_KNOWLEDGE_FILTER_TABS = [
  'all',
  'decision',
  'action',
  'payment_promise',
  'quote',
  'meeting',
] as const;
export type MobileKnowledgeFilterTab = (typeof MOBILE_KNOWLEDGE_FILTER_TABS)[number];
export type MobileKnowledgeSourceKind = 'decision' | 'action' | 'quote' | 'meeting';

export interface MobileKnowledgeHit {
  readonly key: string;
  readonly kind: MobileKnowledgeSourceKind;
  readonly origin: 'offline' | 'online';
  readonly meetingId: string;
  readonly meetingTitle: string;
  readonly heldAt: string;
  readonly text: string;
  readonly speakerOrOwner: string;
  readonly segmentId: string | null;
  readonly startSeconds: number | null;
  readonly isDraft: boolean;
  readonly isPaymentPromise: boolean;
  readonly promiseDates: readonly string[];
  readonly dueLabel: string | null;
  readonly overdue: boolean;
  readonly score: number;
}

export interface MobileKnowledgeCounts {
  readonly all: number;
  readonly decision: number;
  readonly action: number;
  readonly payment_promise: number;
  readonly quote: number;
  readonly meeting: number;
  readonly meetingCount: number;
}

export interface MobileHubSmartViewsCopy {
  readonly chipsHeading: string;
  readonly chips: Readonly<Record<MobileMeetingSmartChip, string>>;
  readonly groupByLabel: string;
  readonly groupModes: Readonly<Record<MobileMeetingGroupBy, string>>;
  readonly groupHeadings: {
    readonly today: string;
    readonly last_7_days: string;
    readonly this_month: string;
    readonly earlier: string;
    readonly linked: string;
    readonly unlinked: string;
  };
  readonly emptyFiltered: string;
  readonly resetFilter: string;
  readonly openQuickSearch: string;
  readonly openQuickSearchA11y: string;
  readonly modalTitle: string;
  readonly modalSubtitle: string;
  readonly searchInputLabel: string;
  readonly searchPlaceholder: string;
  readonly submitOnlineLabel: string;
  readonly submitOnlineBusy: string;
  readonly clearLabel: string;
  readonly closeLabel: string;
  readonly offlineInstantHint: string;
  readonly offlineOnlyNotice: string;
  readonly minCharsOnlineHint: string;
  readonly idleHint: string;
  readonly emptyResults: string;
  readonly emptyFilterResults: string;
  readonly showAllResults: string;
  readonly summaryHits: (hits: number, meetings: number) => string;
  readonly partialErrorBanner: (sources: string) => string;
  readonly filterTabs: Readonly<Record<MobileKnowledgeFilterTab, string>>;
  readonly kindBadges: Readonly<Record<MobileKnowledgeSourceKind, string>>;
  readonly originOfflineBadge: string;
  readonly originOnlineBadge: string;
  readonly paymentPromiseBadge: string;
  readonly promiseDatePrefix: string;
  readonly overdueBadge: string;
  readonly duePrefix: string;
  readonly draftBadge: string;
  readonly sourceNames: {
    readonly decisions: string;
    readonly actions: string;
    readonly quotes: string;
  };
  readonly hitOpenA11y: (kind: string, title: string, text: string) => string;
  readonly untitledMeeting: string;
}

const HUB_SMART_VIEWS_COPY: Readonly<Record<Locale, MobileHubSmartViewsCopy>> = {
  vi: {
    chipsHeading: 'Bộ lọc nhanh',
    chips: {
      all: 'Tất cả',
      needs_action: 'Có việc cần làm',
      customer_deal: 'Khách hàng / Deal',
      project: 'Dự án',
      unlinked: 'Chưa gắn hồ sơ',
      has_media: 'Có ghi âm/video',
      processing_error: 'Đang xử lý / Lỗi',
      this_week: '7 ngày qua',
    },
    groupByLabel: 'Nhóm danh sách',
    groupModes: {
      none: 'Không nhóm',
      date_bucket: 'Theo thời gian',
      link_status: 'Theo hồ sơ gắn',
    },
    groupHeadings: {
      today: 'Hôm nay',
      last_7_days: '7 ngày qua',
      this_month: 'Tháng này',
      earlier: 'Trước đó',
      linked: 'Đã gắn CRM / Dự án',
      unlinked: 'Chưa gắn hồ sơ',
    },
    emptyFiltered: 'Không có cuộc họp nào khớp bộ lọc nhanh đang chọn.',
    resetFilter: 'Xem tất cả cuộc họp',
    openQuickSearch: 'Tìm tri thức nhanh',
    openQuickSearchA11y: 'Mở hộp tìm kiếm tri thức xuyên cuộc họp',
    modalTitle: 'Tìm tri thức xuyên cuộc họp',
    modalSubtitle: 'Lọc tức thì từ dữ liệu đã lưu trên máy. Nhấn Tìm trên máy chủ để tra cứu thêm Quyết định, Việc cần làm và Trích dẫn.',
    searchInputLabel: 'Từ khóa tìm tri thức cuộc họp',
    searchPlaceholder: 'Ví dụ: thanh toán, chiết khấu, hợp đồng...',
    submitOnlineLabel: 'Tìm trên máy chủ',
    submitOnlineBusy: 'Đang tìm trên máy chủ...',
    clearLabel: 'Xóa',
    closeLabel: 'Đóng',
    offlineInstantHint: 'Gõ để lọc tức thì ngoại tuyến (không tốn mạng). Nhấn "Tìm trên máy chủ" khi cần tra cứu sâu.',
    offlineOnlyNotice: 'Đang ngoại tuyến: chỉ hiển thị kết quả từ các cuộc họp đã lưu trên máy.',
    minCharsOnlineHint: 'Nhập ít nhất 2 ký tự để tìm trên máy chủ.',
    idleHint: 'Nhập từ khóa để tìm nhanh Quyết định, Việc cần làm, Hẹn thanh toán, Trích dẫn và Cuộc họp.',
    emptyResults: 'Không tìm thấy mục nào phù hợp.',
    emptyFilterResults: 'Không có kết quả nào thuộc nhóm đang chọn.',
    showAllResults: 'Xem tất cả kết quả',
    summaryHits: (hits, meetings) => `Tìm thấy ${hits} mục trong ${meetings} cuộc họp`,
    partialErrorBanner: (sources) => `Không thể tải từ máy chủ: ${sources}. Vẫn giữ kết quả từ các nguồn khác.`,
    filterTabs: {
      all: 'Tất cả',
      decision: 'Quyết định',
      action: 'Việc cần làm',
      payment_promise: 'Hẹn thanh toán',
      quote: 'Trích dẫn',
      meeting: 'Cuộc họp',
    },
    kindBadges: {
      decision: 'Quyết định',
      action: 'Việc cần làm',
      quote: 'Trích dẫn',
      meeting: 'Cuộc họp',
    },
    originOfflineBadge: 'Trên máy',
    originOnlineBadge: 'Máy chủ',
    paymentPromiseBadge: 'Hẹn thanh toán',
    promiseDatePrefix: 'Ngày hẹn:',
    overdueBadge: 'Quá hạn',
    duePrefix: 'Hạn:',
    draftBadge: 'Bản nháp',
    sourceNames: {
      decisions: 'Sổ quyết định',
      actions: 'Việc cần làm',
      quotes: 'Trích dẫn cuộc họp',
    },
    hitOpenA11y: (kind, title, text) => `Mở ${kind} trong ${title}: ${text}`,
    untitledMeeting: 'Cuộc họp chưa đặt tên',
  },
  en: {
    chipsHeading: 'Smart filters',
    chips: {
      all: 'All',
      needs_action: 'Open actions',
      customer_deal: 'Customer / Deal',
      project: 'Project',
      unlinked: 'Unlinked',
      has_media: 'Audio / Video',
      processing_error: 'Processing / Error',
      this_week: 'Last 7 days',
    },
    groupByLabel: 'Group list',
    groupModes: {
      none: 'No grouping',
      date_bucket: 'By date',
      link_status: 'By link status',
    },
    groupHeadings: {
      today: 'Today',
      last_7_days: 'Last 7 days',
      this_month: 'This month',
      earlier: 'Earlier',
      linked: 'Linked to CRM / Project',
      unlinked: 'Unlinked',
    },
    emptyFiltered: 'No meetings match the selected smart filter.',
    resetFilter: 'Show all meetings',
    openQuickSearch: 'Quick knowledge search',
    openQuickSearchA11y: 'Open quick cross-meeting knowledge search modal',
    modalTitle: 'Quick cross-meeting search',
    modalSubtitle: 'Instant offline filtering across cached meetings. Tap Search server to query Decisions, Open Actions, and Quotes.',
    searchInputLabel: 'Cross-meeting knowledge search query',
    searchPlaceholder: 'Example: payment, discount, contract...',
    submitOnlineLabel: 'Search server',
    submitOnlineBusy: 'Searching server...',
    clearLabel: 'Clear',
    closeLabel: 'Close',
    offlineInstantHint: 'Type to filter cached meetings instantly with zero network calls. Tap "Search server" for deeper lookup.',
    offlineOnlyNotice: 'Offline mode: showing instant matches from cached meetings on this device.',
    minCharsOnlineHint: 'Enter at least 2 characters to search the server.',
    idleHint: 'Type a keyword to find Decisions, Open Actions, Payment Promises, Quotes, and Meetings.',
    emptyResults: 'No matching items found.',
    emptyFilterResults: 'No items match the selected category.',
    showAllResults: 'Show all results',
    summaryHits: (hits, meetings) => `Found ${hits} items across ${meetings} meetings`,
    partialErrorBanner: (sources) => `Could not load from server: ${sources}. Showing results from remaining sources.`,
    filterTabs: {
      all: 'All',
      decision: 'Decisions',
      action: 'Open actions',
      payment_promise: 'Payment promises',
      quote: 'Quotes',
      meeting: 'Meetings',
    },
    kindBadges: {
      decision: 'Decision',
      action: 'Action',
      quote: 'Quote',
      meeting: 'Meeting',
    },
    originOfflineBadge: 'Cached',
    originOnlineBadge: 'Server',
    paymentPromiseBadge: 'Payment promise',
    promiseDatePrefix: 'Promised:',
    overdueBadge: 'Overdue',
    duePrefix: 'Due:',
    draftBadge: 'Draft',
    sourceNames: {
      decisions: 'Decision register',
      actions: 'Open actions',
      quotes: 'Transcript quotes',
    },
    hitOpenA11y: (kind, title, text) => `Open ${kind} in ${title}: ${text}`,
    untitledMeeting: 'Untitled meeting',
  },
};

export function getMobileHubSmartViewsCopy(locale: Locale): MobileHubSmartViewsCopy {
  return locale === 'en' ? HUB_SMART_VIEWS_COPY.en : HUB_SMART_VIEWS_COPY.vi;
}

const VN_OFFSET_MS = 7 * 60 * 60 * 1000;
const DAY_MS = 86_400_000;
const MAX_QUERY_CHARS = 200;
const MAX_QUERY_TOKENS = 8;
const MAX_SNIPPET_CHARS = 220;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Plain ASCII regexes only (100% Hermes-safe: zero Unicode property escapes, zero lookbehinds).
const PAYMENT_PROMISE_KEYWORD_RE =
  /\b(?:thanh toan|chuyen khoan|ck|dat coc|coc|tat toan|cong no|hoa don|payment|deposit|invoice|wire|transfer)\b/;
const PAYMENT_PROMISE_NEGATION_RE =
  /\b(?:khong|chua|huy|ngung|dung|hoan|tu choi|no|not|cancel|cancelled|canceled)(?:\s+[a-z0-9]+){0,2}\s+(?:thanh toan|chuyen khoan|ck|dat coc|coc|tat toan|cong no|hoa don|payment|deposit|invoice|wire|transfer)\b/;
const NUMERIC_DMY_DATE_RE = /\b(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?\b/g;
const ISO_YMD_DATE_RE = /\b(20\d{2})-(\d{2})-(\d{2})\b/g;

function vietnamDayOfMs(ms: number): string {
  return new Date(ms + VN_OFFSET_MS).toISOString().slice(0, 10);
}

function shiftIsoDay(isoDay: string, deltaDays: number): string {
  const ms = Date.parse(`${isoDay}T00:00:00Z`);
  return new Date(ms + deltaDays * DAY_MS).toISOString().slice(0, 10);
}

function resolveClockMs(nowMs?: number): number {
  return typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
}

function meetingTimestampMs(meeting: Pick<MeetingListItem, 'startedAt' | 'createdAt'>): number {
  const started = typeof meeting.startedAt === 'string' ? Date.parse(meeting.startedAt) : Number.NaN;
  if (Number.isFinite(started)) return started;
  return typeof meeting.createdAt === 'string' ? Date.parse(meeting.createdAt) : Number.NaN;
}

function validLinksOf(meeting: MeetingListItem): readonly NonNullable<MeetingListItem['links']>[number][] {
  if (!Array.isArray(meeting.links) || meeting.links.length === 0) return [];
  const valid: NonNullable<MeetingListItem['links']>[number][] = [];
  for (const link of meeting.links) {
    if (!link || typeof link !== 'object') continue;
    if (link.kind !== 'party' && link.kind !== 'deal' && link.kind !== 'project') continue;
    if (typeof link.id !== 'string' || link.id.trim() === '') continue;
    valid.push(link);
  }
  return valid;
}

function openActionCountOf(meeting: MeetingListItem): number {
  const count = meeting.openActionCount;
  return typeof count === 'number' && Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
}

function isThisWeekInVietnam(
  meeting: Pick<MeetingListItem, 'startedAt' | 'createdAt'>,
  today: string,
  sevenDaysAgo: string,
): boolean {
  const ms = meetingTimestampMs(meeting);
  if (!Number.isFinite(ms)) return false;
  const day = vietnamDayOfMs(ms);
  return day >= sevenDaysAgo && day <= today;
}

function matchesChipInternal(
  meeting: MeetingListItem,
  chip: MobileMeetingSmartChip,
  today: string,
  sevenDaysAgo: string,
): boolean {
  if (chip === 'all') return true;
  if (chip === 'needs_action') return openActionCountOf(meeting) > 0;
  if (chip === 'customer_deal') {
    return validLinksOf(meeting).some((l) => l.kind === 'party' || l.kind === 'deal');
  }
  if (chip === 'project') {
    return validLinksOf(meeting).some((l) => l.kind === 'project');
  }
  if (chip === 'unlinked') {
    return validLinksOf(meeting).length === 0;
  }
  if (chip === 'has_media') {
    return meeting.hasAudio === true || meeting.hasVideo === true;
  }
  if (chip === 'processing_error') {
    return meeting.status === 'processing' || meeting.status === 'error';
  }
  return isThisWeekInVietnam(meeting, today, sevenDaysAgo);
}

/**
 * Computes live counts for all 8 mobile smart filter chips in a single O(N) pass.
 * Works 100% offline over cached or live MeetingListItem arrays.
 */
export function computeMobileSmartChipCounts(
  meetings: readonly MeetingListItem[] | null | undefined,
  nowMs?: number,
): Readonly<Record<MobileMeetingSmartChip, number>> {
  let all = 0;
  let needsAction = 0;
  let customerDeal = 0;
  let project = 0;
  let unlinked = 0;
  let hasMedia = 0;
  let processingError = 0;
  let thisWeek = 0;

  if (Array.isArray(meetings) && meetings.length > 0) {
    const today = vietnamDayOfMs(resolveClockMs(nowMs));
    const sevenDaysAgo = shiftIsoDay(today, -6);
    for (const meeting of meetings) {
      if (!meeting || typeof meeting !== 'object') continue;
      all += 1;
      if (openActionCountOf(meeting) > 0) needsAction += 1;

      const links = validLinksOf(meeting);
      let hasCustomerDeal = false;
      let hasProject = false;
      for (const link of links) {
        if (link.kind === 'party' || link.kind === 'deal') hasCustomerDeal = true;
        else if (link.kind === 'project') hasProject = true;
      }
      if (hasCustomerDeal) customerDeal += 1;
      if (hasProject) project += 1;
      if (links.length === 0) unlinked += 1;

      if (meeting.hasAudio === true || meeting.hasVideo === true) hasMedia += 1;
      if (meeting.status === 'processing' || meeting.status === 'error') processingError += 1;
      if (isThisWeekInVietnam(meeting, today, sevenDaysAgo)) thisWeek += 1;
    }
  }

  return {
    all,
    needs_action: needsAction,
    customer_deal: customerDeal,
    project,
    unlinked,
    has_media: hasMedia,
    processing_error: processingError,
    this_week: thisWeek,
  };
}

/** Filters meetings by the chosen smart chip, preserving input order. */
export function filterMeetingsByMobileSmartChip(
  meetings: readonly MeetingListItem[],
  chip: MobileMeetingSmartChip,
  nowMs?: number,
): MeetingListItem[] {
  if (!Array.isArray(meetings) || meetings.length === 0) return [];
  if (chip === 'all') return [...meetings];
  const today = vietnamDayOfMs(resolveClockMs(nowMs));
  const sevenDaysAgo = shiftIsoDay(today, -6);
  return meetings.filter((meeting) => matchesChipInternal(meeting, chip, today, sevenDaysAgo));
}

/**
 * Builds flat FlatList rows for `none`, `date_bucket` (Vietnam UTC+7), or `link_status` grouping.
 * Omits empty groups and preserves relative order inside every group.
 */
export function buildMobileMeetingListRows(
  meetings: readonly MeetingListItem[],
  groupBy: MobileMeetingGroupBy,
  locale: Locale,
  nowMs?: number,
): MobileMeetingListRow[] {
  if (!Array.isArray(meetings) || meetings.length === 0) return [];

  if (groupBy === 'none') {
    return meetings.map((item) => ({
      kind: 'meeting',
      key: `meeting:${item.id}`,
      id: item.id,
      item,
    }));
  }

  const copy = getMobileHubSmartViewsCopy(locale);

  if (groupBy === 'link_status') {
    const linked: MeetingListItem[] = [];
    const unlinked: MeetingListItem[] = [];
    for (const meeting of meetings) {
      if (validLinksOf(meeting).length > 0) linked.push(meeting);
      else unlinked.push(meeting);
    }
    const rows: MobileMeetingListRow[] = [];
    if (linked.length > 0) {
      rows.push({
        kind: 'header',
        key: 'header:linked',
        id: 'header:linked',
        title: copy.groupHeadings.linked,
        count: linked.length,
      });
      for (const item of linked) {
        rows.push({ kind: 'meeting', key: `meeting:${item.id}`, id: item.id, item });
      }
    }
    if (unlinked.length > 0) {
      rows.push({
        kind: 'header',
        key: 'header:unlinked',
        id: 'header:unlinked',
        title: copy.groupHeadings.unlinked,
        count: unlinked.length,
      });
      for (const item of unlinked) {
        rows.push({ kind: 'meeting', key: `meeting:${item.id}`, id: item.id, item });
      }
    }
    return rows;
  }

  const today = vietnamDayOfMs(resolveClockMs(nowMs));
  const sevenDaysAgo = shiftIsoDay(today, -6);
  const monthStart = `${today.slice(0, 7)}-01`;
  const buckets: Record<'today' | 'last_7_days' | 'this_month' | 'earlier', MeetingListItem[]> = {
    today: [],
    last_7_days: [],
    this_month: [],
    earlier: [],
  };

  for (const meeting of meetings) {
    const ms = meetingTimestampMs(meeting);
    if (!Number.isFinite(ms)) {
      buckets.earlier.push(meeting);
      continue;
    }
    const day = vietnamDayOfMs(ms);
    if (day >= today) buckets.today.push(meeting);
    else if (day >= sevenDaysAgo) buckets.last_7_days.push(meeting);
    else if (day >= monthStart) buckets.this_month.push(meeting);
    else buckets.earlier.push(meeting);
  }

  const order: readonly ('today' | 'last_7_days' | 'this_month' | 'earlier')[] = [
    'today',
    'last_7_days',
    'this_month',
    'earlier',
  ];
  const rows: MobileMeetingListRow[] = [];
  for (const bucketKey of order) {
    const bucketItems = buckets[bucketKey];
    if (bucketItems.length === 0) continue;
    rows.push({
      kind: 'header',
      key: `header:${bucketKey}`,
      id: `header:${bucketKey}`,
      title: copy.groupHeadings[bucketKey],
      count: bucketItems.length,
    });
    for (const item of bucketItems) {
      rows.push({ kind: 'meeting', key: `meeting:${item.id}`, id: item.id, item });
    }
  }
  return rows;
}

/**
 * Cleans a raw search query safely for Hermes without Unicode property escapes or lookbehinds.
 */
export function cleanMobileKnowledgeQuery(raw: unknown): string {
  const cleaned = sanitizeHermesDisplayLine(raw);
  if (cleaned.length <= MAX_QUERY_CHARS) return cleaned;
  let out = '';
  for (const ch of cleaned) {
    if (out.length + ch.length > MAX_QUERY_CHARS) break;
    out += ch;
  }
  return out.trim();
}

/**
 * Hermes-safe Vietnamese diacritic folding using NFD + `isCombiningMarkCodePoint` + `đ/Đ -> d`.
 */
export function foldVietnameseForSearch(raw: unknown): string {
  const cleaned = sanitizeHermesDisplayLine(raw);
  if (cleaned === '') return '';
  const decomposed = cleaned.normalize('NFD');
  let out = '';
  for (let i = 0; i < decomposed.length; i += 1) {
    const cp = decomposed.codePointAt(i);
    if (cp === undefined) break;
    const step = cp > 0xffff ? 2 : 1;
    if (step === 2) i += 1;
    if (isCombiningMarkCodePoint(cp)) continue;
    if (cp === 0x0111 || cp === 0x0110) {
      out += 'd';
    } else if (step === 2) {
      out += decomposed.slice(i - 1, i + 1);
    } else {
      out += decomposed.charAt(i);
    }
  }
  return out.toLowerCase().replace(/\s+/g, ' ').trim();
}

function isTokenSeparatorCode(code: number): boolean {
  return (
    code <= 0x20 ||
    (code >= 0x21 && code <= 0x2f) ||
    (code >= 0x3a && code <= 0x40) ||
    (code >= 0x5b && code <= 0x60) ||
    (code >= 0x7b && code <= 0x7e)
  );
}

function splitFoldedWords(folded: string): string[] {
  if (folded === '') return [];
  const words: string[] = [];
  let start = -1;
  for (let i = 0; i < folded.length; i += 1) {
    const sep = isTokenSeparatorCode(folded.charCodeAt(i));
    if (sep) {
      if (start !== -1) {
        words.push(folded.slice(start, i));
        start = -1;
      }
    } else if (start === -1) {
      start = i;
    }
  }
  if (start !== -1) words.push(folded.slice(start));
  return words;
}

function tokenizeQuery(query: string): string[] {
  const folded = foldVietnameseForSearch(query);
  if (folded === '') return [];
  const rawWords = splitFoldedWords(folded);
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const word of rawWords) {
    if (word === '' || seen.has(word)) continue;
    seen.add(word);
    tokens.push(word);
    if (tokens.length >= MAX_QUERY_TOKENS) break;
  }
  return tokens;
}

function matchesFoldedTokens(fields: readonly (string | null | undefined)[], tokens: readonly string[]): boolean {
  if (tokens.length === 0) return false;
  const combined = fields
    .filter((f): f is string => typeof f === 'string' && f.trim() !== '')
    .join(' ');
  if (combined === '') return false;
  const folded = foldVietnameseForSearch(combined);
  if (folded === '') return false;
  const words = splitFoldedWords(folded);
  return tokens.every((token) => words.some((w) => w.startsWith(token)) || folded.includes(token));
}

function isRealCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function extractPlainNumericDates(text: string): string[] {
  if (text === '') return [];
  const dates: string[] = [];
  const seen = new Set<string>();

  // Mask matched ISO YYYY-MM-DD spans before DMY extraction so MM-DD tails never double-match.
  ISO_YMD_DATE_RE.lastIndex = 0;
  const remainingText = text.replace(
    ISO_YMD_DATE_RE,
    (full: string, yStr: string, mStr: string, dStr: string) => {
      const year = Number(yStr);
      const month = Number(mStr);
      const day = Number(dStr);
      if (isRealCalendarDate(year, month, day)) {
        const formatted = `${pad2(day)}/${pad2(month)}/${year}`;
        if (!seen.has(formatted)) {
          seen.add(formatted);
          dates.push(formatted);
        }
        return ' '.repeat(full.length);
      }
      return full;
    },
  );

  NUMERIC_DMY_DATE_RE.lastIndex = 0;
  let match: RegExpExecArray | null = NUMERIC_DMY_DATE_RE.exec(remainingText);
  while (match !== null) {
    const day = Number(match[1]);
    const month = Number(match[2]);
    const rawYear = match[3];
    if (rawYear !== undefined) {
      const year = rawYear.length === 2 ? 2000 + Number(rawYear) : Number(rawYear);
      if (year >= 2000 && year <= 2099 && isRealCalendarDate(year, month, day)) {
        const formatted = `${pad2(day)}/${pad2(month)}/${year}`;
        if (!seen.has(formatted)) {
          seen.add(formatted);
          dates.push(formatted);
        }
      }
    } else if (isRealCalendarDate(2028, month, day)) {
      // 2028 is a leap year so 29/02 is accepted when year is omitted, while 30/02 and 31/04 are rejected.
      const formatted = `${pad2(day)}/${pad2(month)}`;
      if (!seen.has(formatted)) {
        seen.add(formatted);
        dates.push(formatted);
      }
    }
    match = NUMERIC_DMY_DATE_RE.exec(remainingText);
  }

  return dates;
}

/**
 * Hermes-safe deterministic Payment Promise detection using plain ASCII folded keywords
 * and numeric date extraction (zero Unicode property escapes, zero lookbehinds, zero contract imports).
 */
export function detectMobilePaymentPromise(
  rawText: string,
  fallbackWhen?: string | null,
  fallbackWhenDate?: string | null,
): { readonly isPaymentPromise: boolean; readonly promiseDates: readonly string[] } {
  const foldedText = foldVietnameseForSearch(rawText);
  if (foldedText === '' || !PAYMENT_PROMISE_KEYWORD_RE.test(foldedText)) {
    return { isPaymentPromise: false, promiseDates: [] };
  }
  if (PAYMENT_PROMISE_NEGATION_RE.test(foldedText)) {
    return { isPaymentPromise: false, promiseDates: [] };
  }

  let dates = extractPlainNumericDates(foldedText);
  if (dates.length === 0) {
    const fallbacks = [fallbackWhen, fallbackWhenDate];
    for (const candidate of fallbacks) {
      if (typeof candidate !== 'string' || candidate.trim() === '') continue;
      const foldedCandidate = foldVietnameseForSearch(candidate);
      if (foldedCandidate === '') continue;
      const combined = `${foldedText} ${foldedCandidate}`;
      if (PAYMENT_PROMISE_NEGATION_RE.test(combined)) {
        return { isPaymentPromise: false, promiseDates: [] };
      }
      dates = extractPlainNumericDates(foldedCandidate);
      if (dates.length > 0) break;
    }
  }

  if (dates.length === 0) {
    return { isPaymentPromise: false, promiseDates: [] };
  }
  return { isPaymentPromise: true, promiseDates: dates };
}

function truncateDisplay(raw: string, max = MAX_SNIPPET_CHARS): string {
  const cleaned = sanitizeHermesDisplayLine(raw);
  if (cleaned.length <= max) return cleaned;
  let out = '';
  for (const ch of cleaned) {
    if (out.length + ch.length >= max) break;
    out += ch;
  }
  return `${out.trim()}...`;
}

function normalizeUuid(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return UUID_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

function scoreMobileHit(
  text: string,
  meetingTitle: string,
  kind: MobileKnowledgeSourceKind,
  isDraft: boolean,
  isPaymentPromise: boolean,
  tokens: readonly string[],
  foldedQuery: string,
): number {
  let score = kind === 'decision' ? 12 : kind === 'action' ? 10 : kind === 'quote' ? 8 : 6;
  if (isPaymentPromise) score += 6;
  if (isDraft) score -= 15;
  const foldedText = foldVietnameseForSearch(text);
  const foldedTitle = foldVietnameseForSearch(meetingTitle);
  if (foldedQuery !== '' && foldedText.includes(foldedQuery)) {
    score += 40;
  }
  const textWords = splitFoldedWords(foldedText);
  const titleWords = splitFoldedWords(foldedTitle);
  let matchedInText = 0;
  for (const token of tokens) {
    if (textWords.some((w) => w.startsWith(token)) || foldedText.includes(token)) {
      matchedInText += 1;
      score += 8;
    } else if (titleWords.some((w) => w.startsWith(token)) || foldedTitle.includes(token)) {
      score += 4;
    }
  }
  if (tokens.length > 0 && matchedInText === tokens.length) {
    score += 15;
  }
  return score;
}

function safeHeldAtMs(heldAt: string): number {
  if (heldAt === '') return 0;
  const parsed = Date.parse(heldAt);
  return Number.isFinite(parsed) ? parsed : 0;
}

function sortHits(hits: MobileKnowledgeHit[]): MobileKnowledgeHit[] {
  return hits.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const dateDiff = safeHeldAtMs(b.heldAt) - safeHeldAtMs(a.heldAt);
    if (dateDiff !== 0) return dateDiff;
    return a.key.localeCompare(b.key);
  });
}

function isActionItemSearchableOffline(item: MeetingActionItem): boolean {
  // ADR-0047: strictly exclude unpublished drafts and tainted items from offline search.
  if (item.tainted === true) return false;
  if (item.stage !== 'published') return false;
  if (item.status === 'dismissed') return false;
  return true;
}

export interface OfflineKnowledgeSearchInput {
  readonly query: string;
  readonly meetings: readonly MeetingListItem[];
  readonly cachedSnapshot: CachedMeetingsSnapshot | null;
  readonly expectedScope?: {
    readonly serverUrl: string;
    readonly orgSlug: string;
    readonly userId: string | null;
  };
  readonly locale: Locale;
}

/**
 * Instant 100% offline cross-meeting search across live/cached MeetingListItems and
 * cached published details (`published.summary`, `published.decisions`, and published untainted `items`).
 * Strictly enforces tenant scope fencing on `cachedSnapshot` and ADR-0047 draft/taint exclusion.
 */
export function searchOfflineMeetingKnowledge(
  input: OfflineKnowledgeSearchInput,
): MobileKnowledgeHit[] {
  const cleanedQuery = cleanMobileKnowledgeQuery(input.query);
  const tokens = tokenizeQuery(cleanedQuery);
  if (tokens.length === 0) return [];

  const foldedQuery = foldVietnameseForSearch(cleanedQuery);
  const copy = getMobileHubSmartViewsCopy(input.locale);

  const scopeValidSnapshot =
    input.cachedSnapshot &&
    (!input.expectedScope ||
      (input.expectedScope.serverUrl.trim() !== '' &&
        input.expectedScope.orgSlug.trim() !== '' &&
        typeof input.expectedScope.userId === 'string' &&
        input.expectedScope.userId.trim() !== '' &&
        input.cachedSnapshot.serverUrl === input.expectedScope.serverUrl &&
        input.cachedSnapshot.orgSlug === input.expectedScope.orgSlug &&
        input.cachedSnapshot.userId === input.expectedScope.userId))
      ? input.cachedSnapshot
      : null;

  const byId = new Map<string, MeetingListItem>();
  for (const item of input.meetings) {
    const id = normalizeUuid(item?.id);
    if (id && !byId.has(id)) byId.set(id, item);
  }
  if (scopeValidSnapshot) {
    for (const item of scopeValidSnapshot.meetings) {
      const id = normalizeUuid(item?.id);
      if (id && !byId.has(id)) byId.set(id, item);
    }
  }

  const hitsByKey = new Map<string, MobileKnowledgeHit>();

  // 1. Search cached published meeting details (ADR-0047: never search `results.draft` or tainted items).
  if (scopeValidSnapshot) {
    for (const detail of Object.values(scopeValidSnapshot.details)) {
      if (!detail || typeof detail !== 'object') continue;
      const meetingId = normalizeUuid(detail.meetingId || detail.meeting?.id);
      if (!meetingId) continue;
      const meetingTitle =
        sanitizeHermesDisplayLine(detail.meeting?.title) || copy.untitledMeeting;
      const heldAt = detail.meeting?.startedAt ?? detail.meeting?.createdAt ?? '';
      const results = detail.results;
      if (!results) continue;

      const published = results.published;
      if (published && published.stage === 'published' && published.tainted !== true) {
        const summaryText = sanitizeHermesDisplayLine(published.summary);
        if (summaryText !== '' && matchesFoldedTokens([summaryText, meetingTitle], tokens)) {
          const payment = detectMobilePaymentPromise(summaryText);
          const snippet = truncateDisplay(summaryText);
          hitsByKey.set(`meeting:${meetingId}`, {
            key: `meeting:${meetingId}`,
            kind: 'meeting',
            origin: 'offline',
            meetingId,
            meetingTitle,
            heldAt,
            text: snippet,
            speakerOrOwner: '',
            segmentId: null,
            startSeconds: null,
            isDraft: false,
            isPaymentPromise: payment.isPaymentPromise,
            promiseDates: payment.promiseDates,
            dueLabel: null,
            overdue: false,
            score: scoreMobileHit(
              summaryText,
              meetingTitle,
              'meeting',
              false,
              payment.isPaymentPromise,
              tokens,
              foldedQuery,
            ),
          });
        }

        if (Array.isArray(published.decisions)) {
          for (let idx = 0; idx < published.decisions.length; idx += 1) {
            const rawDecision = published.decisions[idx];
            const decisionText = sanitizeHermesDisplayLine(rawDecision);
            if (decisionText === '') continue;
            if (!matchesFoldedTokens([decisionText, meetingTitle], tokens)) continue;
            const payment = detectMobilePaymentPromise(decisionText);
            const key = `decision:${meetingId}:${idx + 1}`;
            hitsByKey.set(key, {
              key,
              kind: 'decision',
              origin: 'offline',
              meetingId,
              meetingTitle,
              heldAt,
              text: truncateDisplay(decisionText),
              speakerOrOwner: '',
              segmentId: null,
              startSeconds: null,
              isDraft: false,
              isPaymentPromise: payment.isPaymentPromise,
              promiseDates: payment.promiseDates,
              dueLabel: null,
              overdue: false,
              score: scoreMobileHit(
                decisionText,
                meetingTitle,
                'decision',
                false,
                payment.isPaymentPromise,
                tokens,
                foldedQuery,
              ),
            });
          }
        }
      }

      if (Array.isArray(results.items)) {
        for (const item of results.items) {
          if (!item || !isActionItemSearchableOffline(item)) continue;
          const actionId = normalizeUuid(item.id);
          const titleText = sanitizeHermesDisplayLine(item.title);
          if (!actionId || titleText === '') continue;
          const whoText = sanitizeHermesDisplayLine(item.who);
          const whenText = sanitizeHermesDisplayLine(item.when);
          if (!matchesFoldedTokens([titleText, whoText, whenText, meetingTitle], tokens)) continue;
          const payment = detectMobilePaymentPromise(titleText, whenText, item.whenDate);
          const dueLabel =
            typeof item.whenDate === 'string' && item.whenDate.trim() !== ''
              ? item.whenDate.trim()
              : whenText !== ''
                ? whenText
                : null;
          const key = `action:${actionId}`;
          hitsByKey.set(key, {
            key,
            kind: 'action',
            origin: 'offline',
            meetingId,
            meetingTitle,
            heldAt,
            text: truncateDisplay(titleText),
            speakerOrOwner: whoText,
            segmentId: null,
            startSeconds: null,
            isDraft: false,
            isPaymentPromise: payment.isPaymentPromise,
            promiseDates: payment.promiseDates,
            dueLabel,
            overdue: false,
            score: scoreMobileHit(
              titleText,
              meetingTitle,
              'action',
              false,
              payment.isPaymentPromise,
              tokens,
              foldedQuery,
            ),
          });
        }
      }
    }
  }

  // 2. Search meeting titles, places, labels, and linked entity names.
  for (const [meetingId, meeting] of byId.entries()) {
    const key = `meeting:${meetingId}`;
    if (hitsByKey.has(key)) continue;
    const titleText = sanitizeHermesDisplayLine(meeting.title) || copy.untitledMeeting;
    const placeText = sanitizeHermesDisplayLine(meeting.place);
    const labelsText = Array.isArray(meeting.labels) ? meeting.labels.join(' ') : '';
    const linksText = validLinksOf(meeting)
      .map((l) => l.name)
      .join(' ');
    if (!matchesFoldedTokens([titleText, placeText, labelsText, linksText], tokens)) continue;
    const heldAt = meeting.startedAt ?? meeting.createdAt ?? '';
    const metaParts: string[] = [];
    if (placeText !== '') metaParts.push(placeText);
    if (linksText !== '') metaParts.push(linksText);
    const displayText = metaParts.length > 0 ? truncateDisplay(metaParts.join(' · ')) : titleText;
    const payment = detectMobilePaymentPromise(`${titleText} ${placeText}`);
    hitsByKey.set(key, {
      key,
      kind: 'meeting',
      origin: 'offline',
      meetingId,
      meetingTitle: titleText,
      heldAt,
      text: displayText,
      speakerOrOwner: '',
      segmentId: null,
      startSeconds: null,
      isDraft: false,
      isPaymentPromise: payment.isPaymentPromise,
      promiseDates: payment.promiseDates,
      dueLabel: null,
      overdue: false,
      score: scoreMobileHit(
        titleText,
        titleText,
        'meeting',
        false,
        payment.isPaymentPromise,
        tokens,
        foldedQuery,
      ),
    });
  }

  return sortHits(Array.from(hitsByKey.values()));
}

export interface OnlineKnowledgeSources {
  readonly decisions?: readonly DecisionRegisterRow[] | null;
  readonly actions?: readonly OpenActionItemRow[] | null;
  readonly quotes?: readonly MeetingSearchHit[] | null;
}

/**
 * Converts bounded online submit results (decisions, open actions, transcript quotes) into MobileKnowledgeHit[].
 */
export function buildOnlineMobileKnowledgeHits(
  sources: OnlineKnowledgeSources,
  query: string,
  locale: Locale,
): MobileKnowledgeHit[] {
  const cleanedQuery = cleanMobileKnowledgeQuery(query);
  const tokens = tokenizeQuery(cleanedQuery);
  const foldedQuery = foldVietnameseForSearch(cleanedQuery);
  const copy = getMobileHubSmartViewsCopy(locale);
  const hitsByKey = new Map<string, MobileKnowledgeHit>();

  if (Array.isArray(sources.decisions)) {
    for (const row of sources.decisions) {
      if (!row || typeof row !== 'object') continue;
      const meetingId = normalizeUuid(row.meetingId);
      const text = sanitizeHermesDisplayLine(row.text);
      if (!meetingId || text === '') continue;
      const meetingTitle = sanitizeHermesDisplayLine(row.meetingTitle) || copy.untitledMeeting;
      const position = Number.isInteger(row.position) && row.position >= 1 ? row.position : 1;
      const payment = detectMobilePaymentPromise(text);
      const key = `decision:${meetingId}:${position}`;
      hitsByKey.set(key, {
        key,
        kind: 'decision',
        origin: 'online',
        meetingId,
        meetingTitle,
        heldAt: typeof row.heldAt === 'string' ? row.heldAt : '',
        text: truncateDisplay(text),
        speakerOrOwner: '',
        segmentId: null,
        startSeconds: null,
        isDraft: false,
        isPaymentPromise: payment.isPaymentPromise,
        promiseDates: payment.promiseDates,
        dueLabel: null,
        overdue: false,
        score: scoreMobileHit(text, meetingTitle, 'decision', false, payment.isPaymentPromise, tokens, foldedQuery),
      });
    }
  }

  if (Array.isArray(sources.actions)) {
    for (const row of sources.actions) {
      if (!row || typeof row !== 'object') continue;
      const meetingId = normalizeUuid(row.meetingId);
      const actionId = normalizeUuid(row.id);
      const text = sanitizeHermesDisplayLine(row.title);
      if (!meetingId || !actionId || text === '') continue;
      const meetingTitle = sanitizeHermesDisplayLine(row.meetingTitle) || copy.untitledMeeting;
      const speakerOrOwner =
        sanitizeHermesDisplayLine(row.who) || sanitizeHermesDisplayLine(row.assigneeSeat);
      const whenText = sanitizeHermesDisplayLine(row.when);
      const payment = detectMobilePaymentPromise(
        text,
        whenText,
        row.assigned ? undefined : row.whenDate,
      );
      const dueLabel =
        typeof row.whenDate === 'string' && row.whenDate.trim() !== ''
          ? row.whenDate.trim()
          : whenText !== ''
            ? whenText
            : null;
      const key = `action:${actionId}`;
      hitsByKey.set(key, {
        key,
        kind: 'action',
        origin: 'online',
        meetingId,
        meetingTitle,
        heldAt: typeof row.heldAt === 'string' ? row.heldAt : '',
        text: truncateDisplay(text),
        speakerOrOwner,
        segmentId: null,
        startSeconds: null,
        isDraft: false,
        isPaymentPromise: payment.isPaymentPromise,
        promiseDates: payment.promiseDates,
        dueLabel,
        overdue: row.overdue === true,
        score: scoreMobileHit(text, meetingTitle, 'action', false, payment.isPaymentPromise, tokens, foldedQuery),
      });
    }
  }

  if (Array.isArray(sources.quotes)) {
    for (const row of sources.quotes) {
      if (!row || typeof row !== 'object') continue;
      const meetingId = normalizeUuid(row.meetingId);
      const segmentId = normalizeUuid(row.segmentId);
      const text = sanitizeHermesDisplayLine(row.text);
      if (!meetingId || !segmentId || text === '') continue;
      const meetingTitle = sanitizeHermesDisplayLine(row.meetingTitle) || copy.untitledMeeting;
      const isDraft = row.stage !== 'published';
      const payment = detectMobilePaymentPromise(text);
      const startSeconds =
        typeof row.startSeconds === 'number' && Number.isFinite(row.startSeconds) && row.startSeconds >= 0
          ? row.startSeconds
          : null;
      const key = `quote:${segmentId}`;
      hitsByKey.set(key, {
        key,
        kind: 'quote',
        origin: 'online',
        meetingId,
        meetingTitle,
        heldAt: typeof row.heldAt === 'string' ? row.heldAt : '',
        text: truncateDisplay(text),
        speakerOrOwner: sanitizeHermesDisplayLine(row.speakerLabel),
        segmentId,
        startSeconds,
        isDraft,
        isPaymentPromise: payment.isPaymentPromise,
        promiseDates: payment.promiseDates,
        dueLabel: null,
        overdue: false,
        score: scoreMobileHit(text, meetingTitle, 'quote', isDraft, payment.isPaymentPromise, tokens, foldedQuery),
      });
    }
  }

  return sortHits(Array.from(hitsByKey.values()));
}

/**
 * Merges offline instant hits and online submit hits, deduplicating by stable key (online overrides offline).
 */
export function mergeMobileKnowledgeHits(
  offlineHits: readonly MobileKnowledgeHit[],
  onlineHits: readonly MobileKnowledgeHit[],
): MobileKnowledgeHit[] {
  const map = new Map<string, MobileKnowledgeHit>();
  for (const hit of offlineHits) {
    map.set(hit.key, hit);
  }
  for (const hit of onlineHits) {
    map.set(hit.key, hit);
  }
  return sortHits(Array.from(map.values()));
}

/** Filters unified knowledge hits by the active modal pill. */
export function filterMobileKnowledgeHits(
  hits: readonly MobileKnowledgeHit[],
  filter: MobileKnowledgeFilterTab,
): MobileKnowledgeHit[] {
  if (filter === 'all') return [...hits];
  if (filter === 'payment_promise') return hits.filter((h) => h.isPaymentPromise);
  return hits.filter((h) => h.kind === filter);
}

/** Summarizes counts for all 6 modal filter pills and distinct meeting count in one O(N) pass. */
export function summarizeMobileKnowledgeHits(
  hits: readonly MobileKnowledgeHit[],
): MobileKnowledgeCounts {
  let decision = 0;
  let action = 0;
  let paymentPromise = 0;
  let quote = 0;
  let meeting = 0;
  const meetings = new Set<string>();

  for (const hit of hits) {
    if (hit.kind === 'decision') decision += 1;
    else if (hit.kind === 'action') action += 1;
    else if (hit.kind === 'quote') quote += 1;
    else meeting += 1;
    if (hit.isPaymentPromise) paymentPromise += 1;
    if (hit.meetingId !== '') meetings.add(hit.meetingId);
  }

  return {
    all: decision + action + quote + meeting,
    decision,
    action,
    payment_promise: paymentPromise,
    quote,
    meeting,
    meetingCount: meetings.size,
  };
}
