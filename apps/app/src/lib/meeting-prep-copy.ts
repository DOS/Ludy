// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic pure helpers for TodayAgenda/UpcomingAgenda quick-triage filters, live status badges,
// Vietnamese diacritic-insensitive upcoming search, and 1-click plain-text pre-meeting prep formatting (#9713).
// Operates strictly on already-loaded member data; zero extra RPCs and 100% functional with AI off.
import {
  AGENDA_PREP_ACTIONS_MAX,
  AGENDA_PREP_DECISIONS_MAX,
  briefItemOwner,
  briefLines,
  factsKeyOf,
  groupedAmount,
  joinServiceFromUrl,
  vietnamToday,
  vnDateOf,
  type AgendaEvent,
  type AgendaPrepItem,
  type BriefAnswer,
  type BriefFacts,
  type BriefLine,
  type MeetingPlatform,
  type SeriesOpenItem,
} from '@ludy/kernel-contract';
import type { OpenActionMemberLike } from './open-actions-filters.ts';
import { foldWord } from './search-fold.ts';
import { foldSegmentWords, parseSearchTerms } from './transcript-search.ts';

export const TODAY_AGENDA_FILTERS = ['all', 'unrecorded', 'recorded', 'hasPrep'] as const;
export type TodayAgendaFilter = (typeof TODAY_AGENDA_FILTERS)[number];

export interface TodayAgendaCounts {
  all: number;
  unrecorded: number;
  recorded: number;
  hasPrep: number;
}

export const UPCOMING_AGENDA_FILTERS = ['all', 'today', 'hasPrep', 'unrecorded'] as const;
export type UpcomingAgendaFilter = (typeof UPCOMING_AGENDA_FILTERS)[number];

export interface UpcomingAgendaCounts {
  all: number;
  today: number;
  hasPrep: number;
  unrecorded: number;
}

export const STARTING_SOON_WINDOW_MS = 15 * 60_000;
export type AgendaTimeStatus = 'in_progress' | 'starting_soon' | null;

const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_DATE_PREFIX_RE = /^(\d{4}-\d{2}-\d{2})(?:[TtZz ]|$)/;
const MAX_JS_DATE_MS = 8_640_000_000_000_000;

const PLATFORM_SEARCH_TEXT: Record<MeetingPlatform, string> = {
  meet: 'Google Meet',
  zoom: 'Zoom',
  teams: 'Microsoft Teams',
};

const TASK_STATUS_LABELS: Record<'vi' | 'en', Record<string, string>> = {
  vi: {
    todo: 'Chưa làm',
    in_progress: 'Đang làm',
    waiting: 'Đang chờ',
    in_review: 'Chờ duyệt',
  },
  en: {
    todo: 'To do',
    in_progress: 'In progress',
    waiting: 'Waiting',
    in_review: 'In review',
  },
};

const SIGN_STATUS_LABELS: Record<'vi' | 'en', Record<string, string>> = {
  vi: {
    sent: 'Đã gửi',
    in_progress: 'Đang ký',
    completed: 'Đã hoàn tất',
  },
  en: {
    sent: 'Sent',
    in_progress: 'In progress',
    completed: 'Completed',
  },
};

const INVOICE_STATUS_LABELS: Record<'vi' | 'en', Record<string, string>> = {
  vi: {
    paid: 'Đã thu',
    open: 'Chưa thu',
    overdue: 'Quá hạn',
  },
  en: {
    paid: 'Paid',
    open: 'Open',
    overdue: 'Overdue',
  },
};

function lookupLabel(map: Readonly<Record<string, string>>, key: string): string {
  const normalizedKey = cleanInline(key);
  if (normalizedKey === '') return '';
  if (Object.hasOwn(map, normalizedKey)) {
    return map[normalizedKey]!;
  }
  return normalizedKey;
}

function normalizeCount(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.trunc(value);
}

function normalizeCitationFacts(facts: readonly number[], maxLine: number): number[] {
  const seen = new Set<number>();
  const valid: number[] = [];
  for (const n of facts) {
    if (!Number.isInteger(n) || n < 1 || n > maxLine || seen.has(n)) continue;
    seen.add(n);
    valid.push(n);
  }
  return valid;
}

function cleanInline(value: string): string {
  return value
    .replace(/\p{Cs}+/gu, '')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, ' ')
    .trim();
}

function cleanMultiline(value: string): string {
  return value
    .replace(/\p{Cs}+/gu, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\p{Zl}\p{Zp}]/gu, '\n')
    .replace(/(?!\n)[\p{Cc}\p{Cf}]/gu, '')
    .trim()
    .replaceAll('\n', '\n  ');
}

function parseValidIsoDay(value: string): { year: string; month: string; day: string } | null {
  const match = ISO_DAY_RE.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const utc = new Date(0);
  utc.setUTCFullYear(year, month - 1, day);
  if (
    Number.isNaN(utc.getTime()) ||
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() !== month - 1 ||
    utc.getUTCDate() !== day
  ) {
    return null;
  }
  return { year: match[1]!, month: match[2]!, day: match[3]! };
}

function safeParseIsoMs(raw: string): number {
  const clean = cleanInline(raw);
  if (clean === '') return Number.NaN;
  const prefixMatch = ISO_DATETIME_DATE_PREFIX_RE.exec(clean);
  if (prefixMatch && !parseValidIsoDay(prefixMatch[1]!)) return Number.NaN;
  const parsed = Date.parse(clean);
  if (!Number.isFinite(parsed) || Math.abs(parsed) > MAX_JS_DATE_MS) return Number.NaN;
  return parsed;
}

function safeVnDateFromIso(raw: string): string {
  const parsed = safeParseIsoMs(raw);
  if (!Number.isFinite(parsed)) return '';
  try {
    const vnDay = vnDateOf(new Date(parsed).toISOString());
    return parseValidIsoDay(vnDay) ? vnDay : '';
  } catch {
    return '';
  }
}

function formatDayForLocale(day: string, locale: 'vi' | 'en'): string {
  const clean = cleanInline(day);
  if (clean === '') return '';
  if (ISO_DAY_RE.test(clean)) {
    const valid = parseValidIsoDay(clean);
    if (!valid) return '';
    return locale === 'vi' ? `${valid.day}/${valid.month}/${valid.year}` : clean;
  }
  const vnDay = safeVnDateFromIso(clean);
  if (vnDay === '') return '';
  const valid = parseValidIsoDay(vnDay);
  if (!valid) return '';
  return locale === 'vi' ? `${valid.day}/${valid.month}/${valid.year}` : vnDay;
}

/** Resolves Vietnam calendar day (YYYY-MM-DD) for an injectable timestamp (defaults to current time). */
export function vietnamDayForMs(nowMs?: number): string {
  if (nowMs === undefined || !Number.isFinite(nowMs) || Math.abs(nowMs) > MAX_JS_DATE_MS) {
    return vietnamToday();
  }
  try {
    const day = vnDateOf(new Date(nowMs).toISOString());
    return parseValidIsoDay(day) ? day : vietnamToday();
  } catch {
    return vietnamToday();
  }
}

/**
 * Deterministic live time-window status for a calendar event:
 * - `'in_progress'` when `startsAt <= nowMs < endsAt`
 * - `'starting_soon'` when `startsAt - 15m <= nowMs < startsAt`
 * - `null` otherwise (or on invalid/reversed timestamps)
 */
export function getAgendaTimeStatus(
  startsAt: string,
  endsAt: string,
  nowMs: number = Date.now(),
): AgendaTimeStatus {
  if (!Number.isFinite(nowMs)) return null;
  const startMs = safeParseIsoMs(startsAt);
  const endMs = safeParseIsoMs(endsAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null;
  if (nowMs >= startMs && nowMs < endMs) return 'in_progress';
  if (nowMs >= startMs - STARTING_SOON_WINDOW_MS && nowMs < startMs) return 'starting_soon';
  return null;
}

/** True when a TodayAgenda item matches the selected quick-triage filter. */
export function matchesTodayAgendaFilter(
  item: { event: Pick<AgendaEvent, 'meetingId'>; brief: Pick<BriefFacts, 'empty'> },
  filter: TodayAgendaFilter,
): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'unrecorded':
      return item.event.meetingId === null;
    case 'recorded':
      return item.event.meetingId !== null;
    case 'hasPrep':
      return !item.brief.empty;
  }
}

/** Computes live counts for TodayAgenda quick-filter pills in a single pass. */
export function countTodayAgendaItems(
  items: readonly { event: Pick<AgendaEvent, 'meetingId'>; brief: Pick<BriefFacts, 'empty'> }[],
): TodayAgendaCounts {
  let unrecorded = 0;
  let recorded = 0;
  let hasPrep = 0;
  for (const item of items) {
    if (item.event.meetingId === null) unrecorded += 1;
    else recorded += 1;
    if (!item.brief.empty) hasPrep += 1;
  }
  return { all: items.length, unrecorded, recorded, hasPrep };
}

/** Filters TodayAgenda items by status filter, preserving array identity on `'all'`. */
export function filterTodayAgendaItems<
  T extends { event: Pick<AgendaEvent, 'meetingId'>; brief: Pick<BriefFacts, 'empty'> },
>(items: readonly T[], filter: TodayAgendaFilter): T[] {
  if (filter === 'all') return items as T[];
  return items.filter((item) => matchesTodayAgendaFilter(item, filter));
}

/** True when an upcoming event starts on the given Vietnam calendar day (`YYYY-MM-DD`). */
export function isAgendaEventToday(
  event: Pick<AgendaEvent, 'startsAt'>,
  todayDay: string = vietnamToday(),
): boolean {
  if (!parseValidIsoDay(todayDay)) return false;
  const eventDay = safeVnDateFromIso(event.startsAt);
  return eventDay !== '' && eventDay === todayDay;
}

function normalizeLookupId(value: string): string {
  return cleanInline(value).toLowerCase();
}

function buildNormalizedAgendaIdSet(prepByAgendaId: ReadonlyMap<string, unknown>): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const key of prepByAgendaId.keys()) {
    const normalized = normalizeLookupId(key);
    if (normalized !== '') ids.add(normalized);
  }
  return ids;
}

function hasUpcomingEventPrepInSet(
  event: Pick<AgendaEvent, 'id' | 'meetingId'>,
  normalizedPrepIds: ReadonlySet<string>,
): boolean {
  if (event.meetingId !== null) return false;
  const normalizedId = normalizeLookupId(event.id);
  return normalizedId !== '' && normalizedPrepIds.has(normalizedId);
}

// Single-event fallback check; batch count/filter helpers pre-build a normalized Set for O(N+M).
function hasUpcomingEventPrep(
  event: Pick<AgendaEvent, 'id' | 'meetingId'>,
  prepByAgendaId: ReadonlyMap<string, unknown>,
): boolean {
  if (event.meetingId !== null) return false;
  const normalizedId = normalizeLookupId(event.id);
  if (normalizedId === '') return false;
  if (prepByAgendaId.has(normalizedId) || prepByAgendaId.has(event.id)) return true;
  for (const key of prepByAgendaId.keys()) {
    if (normalizeLookupId(key) === normalizedId) return true;
  }
  return false;
}

/**
 * Vietnamese diacritic-insensitive search over an upcoming event's title and safe video platform name
 * (Google Meet / Zoom / Microsoft Teams), never matching raw join URL paths.
 */
export function matchesUpcomingAgendaSearch(
  event: Pick<AgendaEvent, 'title' | 'joinUrl'>,
  query: string,
): boolean {
  const trimmed = cleanInline(query);
  if (trimmed === '') return true;
  const cleanTitle = cleanInline(event.title);
  const service = joinServiceFromUrl(event.joinUrl);
  const platform = service !== null ? lookupLabel(PLATFORM_SEARCH_TEXT, service) : '';
  const haystack =
    platform !== '' ? (cleanTitle !== '' ? `${cleanTitle} ${platform}` : platform) : cleanTitle;
  const terms = parseSearchTerms(trimmed);
  if (terms.length === 0) {
    return foldWord(haystack).includes(foldWord(trimmed));
  }
  const words = foldSegmentWords(haystack);
  if (words.length === 0) return false;
  for (const term of terms) {
    if (!words.some((word) => word.startsWith(term))) return false;
  }
  return true;
}

/** True when an upcoming event satisfies the selected quick-triage filter pill. */
export function matchesUpcomingAgendaFilter(
  event: Pick<AgendaEvent, 'id' | 'startsAt' | 'meetingId'>,
  filter: UpcomingAgendaFilter,
  prepByAgendaId: ReadonlyMap<string, unknown>,
  todayDay: string = vietnamToday(),
): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'today':
      return isAgendaEventToday(event, todayDay);
    case 'hasPrep':
      return hasUpcomingEventPrep(event, prepByAgendaId);
    case 'unrecorded':
      return event.meetingId === null;
  }
}

/** Computes live counts for UpcomingAgenda quick-filter pills in a single pass. */
export function countUpcomingAgendaItems(
  events: readonly Pick<AgendaEvent, 'id' | 'startsAt' | 'meetingId'>[],
  prepByAgendaId: ReadonlyMap<string, unknown>,
  todayDay: string = vietnamToday(),
): UpcomingAgendaCounts {
  let today = 0;
  let hasPrep = 0;
  let unrecorded = 0;
  const normalizedPrepIds =
    events.length > 0 && prepByAgendaId.size > 0
      ? buildNormalizedAgendaIdSet(prepByAgendaId)
      : null;
  for (const event of events) {
    if (isAgendaEventToday(event, todayDay)) today += 1;
    if (normalizedPrepIds !== null && hasUpcomingEventPrepInSet(event, normalizedPrepIds)) {
      hasPrep += 1;
    }
    if (event.meetingId === null) unrecorded += 1;
  }
  return { all: events.length, today, hasPrep, unrecorded };
}

export interface FilterUpcomingAgendaOptions {
  filter: UpcomingAgendaFilter;
  query?: string | undefined;
  prepByAgendaId: ReadonlyMap<string, unknown>;
  todayDay?: string | undefined;
}

/** Filters UpcomingAgenda events by combined diacritic-insensitive search and quick-filter pill. */
export function filterUpcomingAgendaEvents<
  T extends Pick<AgendaEvent, 'id' | 'title' | 'startsAt' | 'joinUrl' | 'meetingId'>,
>(events: readonly T[], options: FilterUpcomingAgendaOptions): T[] {
  const query = options.query !== undefined ? cleanInline(options.query) : '';
  if (options.filter === 'all' && query === '') return events as T[];
  const todayDay = options.todayDay ?? vietnamToday();
  const normalizedPrepIds =
    options.filter === 'hasPrep' && events.length > 0 && options.prepByAgendaId.size > 0
      ? buildNormalizedAgendaIdSet(options.prepByAgendaId)
      : null;
  return events.filter((event) => {
    if (query !== '' && !matchesUpcomingAgendaSearch(event, query)) return false;
    if (options.filter === 'hasPrep') {
      return normalizedPrepIds !== null && hasUpcomingEventPrepInSet(event, normalizedPrepIds);
    }
    return matchesUpcomingAgendaFilter(event, options.filter, options.prepByAgendaId, todayDay);
  });
}

/**
 * True only when Vy's brief recap is written, has at least one sentence, carries a non-empty `factsKey`,
 * and matches the currently displayed `pageKey` (strictly rejecting stale or unkeyed recaps).
 */
export function isBriefAnswerFresh(
  answer: BriefAnswer | null | undefined,
  pageKey: string,
): answer is BriefAnswer {
  return (
    pageKey.trim() !== '' &&
    answer !== null &&
    answer !== undefined &&
    answer.state === 'written' &&
    answer.sentences.length > 0 &&
    typeof answer.factsKey === 'string' &&
    answer.factsKey === pageKey
  );
}

function buildMemberLabelMap(members: readonly OpenActionMemberLike[]): Map<string, string> {
  const byUserId = new Map<string, string>();
  for (const member of members) {
    const key = normalizeLookupId(member.userId);
    if (key === '' || byUserId.has(key)) continue;
    const displayName = member.displayName !== null ? cleanInline(member.displayName) : '';
    const label = displayName !== '' ? displayName : cleanInline(member.email);
    byUserId.set(key, label);
  }
  return byUserId;
}

function resolveBriefItemOwner(
  item: SeriesOpenItem,
  members: readonly OpenActionMemberLike[] | ReadonlyMap<string, string>,
): string {
  if (item.whoMoved === true) return '';
  if (item.whoUserId) {
    const lookupKey = normalizeLookupId(item.whoUserId);
    if (lookupKey !== '') {
      if ('get' in members) {
        const label = members.get(lookupKey);
        if (label !== undefined && label !== '') return label;
      } else {
        const found = members.find((m) => normalizeLookupId(m.userId) === lookupKey);
        if (found) {
          const displayName = found.displayName !== null ? cleanInline(found.displayName) : '';
          const label = displayName !== '' ? displayName : cleanInline(found.email);
          if (label !== '') return label;
        }
      }
    }
    return cleanInline(item.who);
  }
  return cleanInline(briefItemOwner(item));
}

function formatBriefOpenItem(
  n: number,
  item: SeriesOpenItem,
  locale: 'vi' | 'en',
  members: readonly OpenActionMemberLike[] | ReadonlyMap<string, string>,
): string {
  const title = cleanMultiline(item.title);
  if (title === '') return '';
  const unassignedLabel = locale === 'en' ? 'Unassigned' : 'Chưa giao';
  const duePrefix = locale === 'en' ? 'Due' : 'Hạn';
  const meta: string[] = [];
  const owner = resolveBriefItemOwner(item, members);
  if (owner !== '') meta.push(owner);
  if (item.assigned) {
    if (item.taskStatus !== null) {
      const statusText = lookupLabel(TASK_STATUS_LABELS[locale], item.taskStatus);
      if (statusText !== '') meta.push(statusText);
    }
  } else {
    meta.push(unassignedLabel);
  }
  const due = item.due !== null ? safeVnDateFromIso(item.due) : (item.whenDate ?? '');
  if (due !== '') {
    const formattedDue = formatDayForLocale(due, locale);
    if (formattedDue !== '') meta.push(`${duePrefix}: ${formattedDue}`);
  }
  return meta.length > 0 ? `- [${n}] ${title} (${meta.join(' | ')})` : `- [${n}] ${title}`;
}

function formatMoneyAmount(amount: string, currency: string): string {
  const cleanAmount = cleanInline(amount);
  if (cleanAmount === '') return '';
  const formatted = cleanInline(groupedAmount(cleanAmount));
  if (formatted === '') return '';
  const cleanCurrency = cleanInline(currency);
  return cleanCurrency !== '' ? `${formatted} ${cleanCurrency}` : formatted;
}

export interface FormatBriefPrepOptions {
  locale?: 'vi' | 'en' | undefined;
  members?: readonly OpenActionMemberLike[] | undefined;
  vyAnswer?: BriefAnswer | null | undefined;
  eventTitle?: string | undefined;
}

/**
 * Formats deterministic `BriefFacts` (prior decisions, open action items, open deals, and any
 * linked supplier/receivable/eSign facts) into clean plain text for pasting into chat before a call.
 * Appends Vy's draft recap ONLY when present and matching the current `pageKey` (`answer.factsKey === pageKey`).
 */
export function formatBriefPrepPlainText(
  facts: BriefFacts,
  options: FormatBriefPrepOptions = {},
): string {
  if (facts.empty) return '';
  const lines = briefLines(facts);
  if (lines.length === 0) return '';

  const locale = options.locale ?? 'vi';
  const members = options.members ?? [];
  const pageKey = factsKeyOf(lines.map((line) => line.text));
  const ofKind = (kind: BriefLine['kind']) => lines.filter((line) => line.kind === kind);

  const headingBase = locale === 'en' ? 'Prepare for the meeting' : 'Chuẩn bị cho buổi họp';
  const cleanTitle = options.eventTitle ? cleanInline(options.eventTitle) : '';
  const headerLines = [cleanTitle !== '' ? `${headingBase}: ${cleanTitle}` : headingBase];

  if (facts.previous) {
    const prevTitle = cleanInline(facts.previous.title);
    const prevDate = formatDayForLocale(facts.previous.startedAt, locale);
    if (prevTitle !== '' && prevDate !== '') {
      headerLines.push(
        locale === 'en'
          ? `From the previous meeting "${prevTitle}" on ${prevDate}`
          : `Từ buổi họp trước "${prevTitle}" ngày ${prevDate}`,
      );
    } else if (prevTitle !== '') {
      headerLines.push(prevTitle);
    }
  }

  const sections: string[] = [headerLines.join('\n')];

  if (isBriefAnswerFresh(options.vyAnswer, pageKey)) {
    const vyHeading = locale === 'en' ? 'Vy summary (draft):' : 'Vy tóm tắt (bản nháp):';
    const citePrefix = locale === 'en' ? 'Based on' : 'Căn cứ';
    const vyLines = options.vyAnswer.sentences.flatMap((s) => {
      if (cleanInline(s.text) === '') return [];
      const validFacts = normalizeCitationFacts(s.facts, lines.length);
      if (validFacts.length === 0) return [];
      const text = cleanMultiline(s.text);
      return [`- ${text} (${citePrefix}: ${validFacts.join(', ')})`];
    });
    if (vyLines.length > 0) {
      sections.push([vyHeading, ...vyLines].join('\n'));
    }
  }

  const decisionLines = ofKind('decision');
  if (decisionLines.length > 0) {
    const heading =
      locale === 'en' ? 'Decided at the previous meeting:' : 'Đã chốt ở buổi trước:';
    const formatted = decisionLines.flatMap((line, index) => {
      const text = facts.decisions[index];
      if (!text) return [];
      const clean = cleanMultiline(text);
      return clean !== '' ? [`- [${line.n}] ${clean}`] : [];
    });
    if (formatted.length > 0) sections.push([heading, ...formatted].join('\n'));
  }

  const itemLines = ofKind('item');
  if (itemLines.length > 0) {
    const heading = locale === 'en' ? 'Still open:' : 'Việc còn dở:';
    const memberLabels = buildMemberLabelMap(members);
    const formatted = itemLines.flatMap((line, index) => {
      const item = facts.items[index];
      if (!item) return [];
      const lineText = formatBriefOpenItem(line.n, item, locale, memberLabels);
      return lineText !== '' ? [lineText] : [];
    });
    if (formatted.length > 0) sections.push([heading, ...formatted].join('\n'));
  }

  const dealLines = ofKind('deal');
  if (dealLines.length > 0) {
    const customerName = facts.customer ? cleanInline(facts.customer.name) : '';
    const heading =
      locale === 'en'
        ? customerName !== ''
          ? `Open deals (${customerName}):`
          : 'Open deals:'
        : customerName !== ''
          ? `Deal đang mở (${customerName}):`
          : 'Deal đang mở:';
    const closePrefix = locale === 'en' ? 'Expected close' : 'Dự kiến chốt';
    const formatted = dealLines.flatMap((line, index) => {
      const deal = facts.deals[index];
      if (!deal) return [];
      const title = cleanInline(deal.title);
      if (title === '') return [];
      const meta: string[] = [];
      const stage = cleanInline(deal.stage);
      if (stage !== '') meta.push(stage);
      if (deal.amount !== null) {
        const formattedAmount = formatMoneyAmount(deal.amount, 'VND');
        if (formattedAmount !== '') meta.push(formattedAmount);
      }
      if (deal.expectedClose !== null) {
        const closeDate = formatDayForLocale(deal.expectedClose, locale);
        if (closeDate !== '') meta.push(`${closePrefix}: ${closeDate}`);
      }
      return [meta.length > 0 ? `- [${line.n}] ${title} (${meta.join(' | ')})` : `- [${line.n}] ${title}`];
    });
    if (formatted.length > 0) sections.push([heading, ...formatted].join('\n'));
  }

  const supplierPayable = ofKind('supplier_payable');
  const supplierBills = ofKind('supplier_bill');
  if (facts.supplier !== null && (supplierPayable.length > 0 || supplierBills.length > 0)) {
    const customerName = facts.customer ? cleanInline(facts.customer.name) : '';
    const heading =
      locale === 'en'
        ? customerName !== ''
          ? `Payables and recent bills (${customerName}):`
          : 'Payables and recent bills:'
        : customerName !== ''
          ? `Công nợ và hóa đơn gần nhất (${customerName}):`
          : 'Công nợ và hóa đơn gần nhất:';
    const formatted: string[] = [];
    if (supplierPayable[0]) {
      const totals = facts.supplier.payableTotals
        .map((total) => formatMoneyAmount(total.amount, total.currency))
        .filter((t) => t !== '')
        .join(', ');
      const omitted = normalizeCount(facts.supplier.omittedCurrencyCount);
      const payableCount = normalizeCount(facts.supplier.payableCount);
      const meta: string[] = [
        ...(omitted > 0
          ? [
              locale === 'en'
                ? `+${omitted} other ${omitted === 1 ? 'currency' : 'currencies'}`
                : `+${omitted} loại tiền tệ khác`,
            ]
          : []),
        locale === 'en'
          ? `${payableCount} unpaid ${payableCount === 1 ? 'bill' : 'bills'}`
          : `${payableCount} hóa đơn chưa trả`,
      ];
      if (facts.supplier.oldestPayableDate !== null) {
        const sinceDate = formatDayForLocale(facts.supplier.oldestPayableDate, locale);
        if (sinceDate !== '') {
          meta.push(locale === 'en' ? `since ${sinceDate}` : `từ ${sinceDate}`);
        }
      }
      const label = locale === 'en' ? 'Payable' : 'Cần trả';
      const head = totals !== '' ? `${label}: ${totals}` : label;
      formatted.push(`- [${supplierPayable[0].n}] ${head} (${meta.join(' | ')})`);
    }
    for (let index = 0; index < supplierBills.length; index += 1) {
      const line = supplierBills[index];
      const bill = facts.supplier.recentBills[index];
      if (!line || !bill) continue;
      const num = cleanInline(bill.number) || (locale === 'en' ? 'Bill without number' : 'Hóa đơn không số');
      const billDate = formatDayForLocale(bill.date, locale);
      const billTotal = formatMoneyAmount(bill.total, bill.currency);
      const statusText = bill.paid
        ? locale === 'en'
          ? 'Paid'
          : 'Đã trả'
        : locale === 'en'
          ? 'Unpaid'
          : 'Chưa trả';
      const meta = [
        ...(billDate !== '' ? [billDate] : []),
        ...(billTotal !== '' ? [billTotal] : []),
        statusText,
      ];
      formatted.push(`- [${line.n}] ${num} (${meta.join(' | ')})`);
    }
    if (formatted.length > 0) sections.push([heading, ...formatted].join('\n'));
  }

  const receivableOpen = ofKind('customer_receivable');
  const receivableInvoices = ofKind('customer_invoice');
  if (facts.receivable !== null && (receivableOpen.length > 0 || receivableInvoices.length > 0)) {
    const customerName = facts.customer ? cleanInline(facts.customer.name) : '';
    const heading =
      locale === 'en'
        ? customerName !== ''
          ? `Receivables and recent invoices (${customerName}):`
          : 'Receivables and recent invoices:'
        : customerName !== ''
          ? `Công nợ phải thu và hóa đơn gần nhất (${customerName}):`
          : 'Công nợ phải thu và hóa đơn gần nhất:';
    const formatted: string[] = [];
    if (receivableOpen[0]) {
      const totals = facts.receivable.openTotals
        .map((total) => formatMoneyAmount(total.amount, total.currency))
        .filter((t) => t !== '')
        .join(', ');
      const omitted = normalizeCount(facts.receivable.omittedCurrencyCount);
      const openCount = normalizeCount(facts.receivable.openCount);
      const overdueCount = normalizeCount(facts.receivable.overdueCount);
      const meta: string[] = [
        ...(omitted > 0
          ? [
              locale === 'en'
                ? `+${omitted} other ${omitted === 1 ? 'currency' : 'currencies'}`
                : `+${omitted} loại tiền tệ khác`,
            ]
          : []),
        locale === 'en'
          ? `${openCount} open ${openCount === 1 ? 'invoice' : 'invoices'}`
          : `${openCount} hóa đơn chưa thu`,
      ];
      if (overdueCount > 0 && facts.receivable.overdueTotals.length > 0) {
        const overdueTotals = facts.receivable.overdueTotals
          .map((total) => formatMoneyAmount(total.amount, total.currency))
          .filter((t) => t !== '')
          .join(', ');
        if (overdueTotals !== '') {
          meta.push(
            locale === 'en'
              ? `${overdueCount} overdue: ${overdueTotals}`
              : `${overdueCount} quá hạn: ${overdueTotals}`,
          );
        } else {
          meta.push(locale === 'en' ? `${overdueCount} overdue` : `${overdueCount} quá hạn`);
        }
      }
      const label = locale === 'en' ? 'Receivable' : 'Phải thu';
      const head = totals !== '' ? `${label}: ${totals}` : label;
      formatted.push(`- [${receivableOpen[0].n}] ${head} (${meta.join(' | ')})`);
    }
    for (let index = 0; index < receivableInvoices.length; index += 1) {
      const line = receivableInvoices[index];
      const inv = facts.receivable.recentInvoices[index];
      if (!line || !inv) continue;
      const num = cleanInline(inv.number) || (locale === 'en' ? 'Invoice without number' : 'Hóa đơn không số');
      const dueDate = formatDayForLocale(inv.dueOn, locale);
      const duePrefix = locale === 'en' ? 'Due' : 'Hạn';
      const statusText = lookupLabel(INVOICE_STATUS_LABELS[locale], inv.status);
      const invTotal = formatMoneyAmount(inv.total, inv.currency);
      const meta = [
        ...(invTotal !== '' ? [invTotal] : []),
        ...(dueDate !== '' ? [`${duePrefix}: ${dueDate}`] : []),
        ...(statusText !== '' ? [statusText] : []),
      ];
      formatted.push(meta.length > 0 ? `- [${line.n}] ${num} (${meta.join(' | ')})` : `- [${line.n}] ${num}`);
    }
    if (formatted.length > 0) sections.push([heading, ...formatted].join('\n'));
  }

  const signContracts = ofKind('sign_contract');
  const signObligations = ofKind('sign_obligation');
  if (facts.sign !== null && (signContracts.length > 0 || signObligations.length > 0)) {
    const customerName = facts.customer ? cleanInline(facts.customer.name) : '';
    const heading =
      locale === 'en'
        ? customerName !== ''
          ? `eSign contracts and obligations (${customerName}):`
          : 'eSign contracts and obligations:'
        : customerName !== ''
          ? `Hợp đồng ký kết và nghĩa vụ (${customerName}):`
          : 'Hợp đồng ký kết và nghĩa vụ:';
    const formatted: string[] = [];
    for (let index = 0; index < signContracts.length; index += 1) {
      const line = signContracts[index];
      const contract = facts.sign.contracts[index];
      if (!line || !contract) continue;
      const title = cleanInline(contract.title);
      if (title === '') continue;
      const statusText = lookupLabel(SIGN_STATUS_LABELS[locale], contract.status);
      const signedCount = normalizeCount(contract.signedCount);
      const signerCount = normalizeCount(contract.signerCount);
      const progress =
        locale === 'en'
          ? `${signedCount}/${signerCount} signed`
          : `Đã ký ${signedCount}/${signerCount}`;
      const meta = [...(statusText !== '' ? [statusText] : []), progress];
      formatted.push(`- [${line.n}] ${title} (${meta.join(' | ')})`);
    }
    for (let index = 0; index < signObligations.length; index += 1) {
      const line = signObligations[index];
      const obl = facts.sign.obligations[index];
      if (!line || !obl) continue;
      const title = cleanInline(obl.title);
      if (title === '') continue;
      const meta: string[] = [];
      if (obl.contractValue !== null) {
        const formattedValue = formatMoneyAmount(obl.contractValue, obl.currency);
        if (formattedValue !== '') meta.push(formattedValue);
      }
      if (obl.expiryDate !== null) {
        const exp = formatDayForLocale(obl.expiryDate, locale);
        if (exp !== '') meta.push(locale === 'en' ? `Expires: ${exp}` : `Hết hạn: ${exp}`);
      }
      const pendingCount = normalizeCount(obl.pendingCount);
      if (pendingCount > 0) {
        meta.push(
          locale === 'en'
            ? `${pendingCount} pending`
            : `${pendingCount} nghĩa vụ chờ xử lý`,
        );
      }
      formatted.push(meta.length > 0 ? `- [${line.n}] ${title} (${meta.join(' | ')})` : `- [${line.n}] ${title}`);
    }
    if (formatted.length > 0) sections.push([heading, ...formatted].join('\n'));
  }

  return sections.length > 1 ? sections.join('\n\n') : '';
}

export interface FormatUpcomingPrepOptions {
  locale?: 'vi' | 'en' | undefined;
  eventTitle?: string | undefined;
}

/**
 * Formats deterministic prior decisions and open action items from `AgendaPrepItem`
 * (already loaded via `orpc.meetings.agenda.prep`) as clean plain text for pre-call pasting.
 */
export function formatUpcomingPrepPlainText(
  item: AgendaPrepItem,
  options: FormatUpcomingPrepOptions = {},
): string {
  const locale = options.locale ?? 'vi';
  const decisions = item.decisions
    .map(cleanMultiline)
    .filter((d) => d !== '')
    .slice(0, AGENDA_PREP_DECISIONS_MAX);
  const openActions = item.openActions
    .flatMap((action) => {
      const title = cleanMultiline(action.title);
      if (title === '') return [];
      const due = action.dueDate ? formatDayForLocale(action.dueDate, locale) : '';
      return [{ title, due }];
    })
    .slice(0, AGENDA_PREP_ACTIONS_MAX);

  if (decisions.length === 0 && openActions.length === 0) return '';

  const headingBase = locale === 'en' ? 'Prepare for the meeting' : 'Chuẩn bị cho buổi họp';
  const cleanTitle = options.eventTitle ? cleanInline(options.eventTitle) : '';
  const headerLines = [cleanTitle !== '' ? `${headingBase}: ${cleanTitle}` : headingBase];

  const prevTitle = cleanInline(item.previousMeetingTitle);
  const prevDate = formatDayForLocale(item.previousMeetingDate, locale);
  if (prevTitle !== '' && prevDate !== '') {
    headerLines.push(
      locale === 'en'
        ? `From the previous meeting "${prevTitle}" on ${prevDate}`
        : `Từ buổi họp trước "${prevTitle}" ngày ${prevDate}`,
    );
  } else if (prevTitle !== '') {
    headerLines.push(prevTitle);
  }

  const sections: string[] = [headerLines.join('\n')];

  if (decisions.length > 0) {
    const heading =
      locale === 'en' ? 'Decided at the previous meeting:' : 'Đã chốt ở buổi trước:';
    sections.push([heading, ...decisions.map((decision) => `- ${decision}`)].join('\n'));
  }

  if (openActions.length > 0) {
    const heading = locale === 'en' ? 'Still open:' : 'Việc còn dở:';
    const duePrefix = locale === 'en' ? 'Due' : 'Hạn';
    const actionLines = openActions.map((action) =>
      action.due !== ''
        ? `- [ ] ${action.title} (${duePrefix}: ${action.due})`
        : `- [ ] ${action.title}`,
    );
    sections.push([heading, ...actionLines].join('\n'));
  }

  return sections.join('\n\n');
}
