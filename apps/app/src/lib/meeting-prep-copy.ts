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
// Strict ISO-8601 date or datetime: rejects slash-formatted or non-ISO dates that Date.parse() would roll over.
const STRICT_ISO_TIMESTAMP_RE =
  /^(\d{4}-\d{2}-\d{2})(?:[Tt ]([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(?:\.(\d{1,9}))?)?(?:[Zz]|([+-])([01]\d|2[0-3]):?([0-5]\d))?)?$/;
const STRICT_DECIMAL_AMOUNT_RE = /^-?\d+(?:\.\d+)?$/;
const INVISIBLE_FILLERS_AND_FORMAT_RE =
  /[\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180E\u2800\u3164\uFFA0]+/gu;
const RAW_UUID_PATTERN =
  /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/gi;
const PAREN_UUID_PATTERN =
  /\(\s*(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])\s*\)/gi;
const MAX_JS_DATE_MS = 8_640_000_000_000_000;
const EMPTY_PREP_MAP: ReadonlyMap<string, unknown> = new Map();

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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isReadableMap(value: unknown): value is ReadonlyMap<unknown, unknown> {
  return value instanceof Map;
}

function isTodayAgendaFilter(value: unknown): value is TodayAgendaFilter {
  return value === 'all' || value === 'unrecorded' || value === 'recorded' || value === 'hasPrep';
}

function isUpcomingAgendaFilter(value: unknown): value is UpcomingAgendaFilter {
  return value === 'all' || value === 'today' || value === 'hasPrep' || value === 'unrecorded';
}

function isValidTodayAgendaItem(
  item: unknown,
): item is { event: Pick<AgendaEvent, 'meetingId'>; brief: Pick<BriefFacts, 'empty'> } {
  return isPlainRecord(item) && isPlainRecord(item.event) && isPlainRecord(item.brief);
}

function hasRecordedMeeting(event: Record<string, unknown>): boolean {
  return typeof event.meetingId === 'string' && cleanInline(event.meetingId) !== '';
}

function lookupLabel(map: Readonly<Record<string, string>>, key: unknown): string {
  const normalizedKey = cleanInline(key);
  if (normalizedKey === '') return '';
  if (Object.hasOwn(map, normalizedKey)) {
    return map[normalizedKey]!;
  }
  return normalizedKey;
}

function normalizeCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.trunc(value);
}

function normalizeCitationFacts(facts: unknown, maxLine: number): number[] {
  if (!Array.isArray(facts)) return [];
  const seen = new Set<number>();
  const valid: number[] = [];
  for (const n of facts) {
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > maxLine || seen.has(n)) continue;
    seen.add(n);
    valid.push(n);
  }
  return valid;
}

function cleanInline(value: unknown): string {
  if (typeof value !== 'string' || value === '') return '';
  return value
    .replace(/\p{Cs}+/gu, '')
    .replace(INVISIBLE_FILLERS_AND_FORMAT_RE, '')
    .replace(/[\r\n\t\v\f\u0085\p{Zl}\p{Zp}\s]+/gu, ' ')
    .replace(/\p{Cc}+/gu, '')
    .replace(/ {2,}/g, ' ')
    .normalize('NFC')
    .trim();
}

function cleanMultiline(value: unknown): string {
  if (typeof value !== 'string' || value === '') return '';
  return value
    .replace(/\p{Cs}+/gu, '')
    .replace(INVISIBLE_FILLERS_AND_FORMAT_RE, '')
    .replace(/\r\n?|\u0085|[\p{Zl}\p{Zp}]/gu, '\n')
    .replace(/[\t\v\f]+/g, ' ')
    .replace(/(?!\n)\p{Cc}+/gu, '')
    .normalize('NFC')
    .trim()
    .replaceAll('\n', '\n  ');
}

function scrubUuidLabel(value: unknown): string {
  const cleaned = cleanInline(value);
  if (cleaned === '') return '';
  const withoutUuid = cleaned
    .replace(PAREN_UUID_PATTERN, '')
    .replace(RAW_UUID_PATTERN, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (withoutUuid === '' || withoutUuid.startsWith('@')) return '';
  return withoutUuid;
}

function parseValidIsoDay(value: unknown): { year: string; month: string; day: string } | null {
  if (typeof value !== 'string') return null;
  const match = ISO_DAY_RE.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const utc = new Date(0);
  utc.setUTCFullYear(year, month - 1, day);
  utc.setUTCHours(0, 0, 0, 0);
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

function safeParseIsoMs(raw: unknown): number {
  const clean = cleanInline(raw);
  if (clean === '') return Number.NaN;
  const match = STRICT_ISO_TIMESTAMP_RE.exec(clean);
  if (!match) return Number.NaN;
  if (!parseValidIsoDay(match[1])) return Number.NaN;
  let normalized =
    clean.length > 10 && clean.charAt(10) === ' '
      ? `${clean.slice(0, 10)}T${clean.slice(11)}`
      : clean;
  normalized = normalized.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  const parsed = Date.parse(normalized);
  if (!Number.isFinite(parsed) || Math.abs(parsed) > MAX_JS_DATE_MS) return Number.NaN;
  return parsed;
}

function safeVnDateFromIso(raw: unknown): string {
  const parsed = safeParseIsoMs(raw);
  if (!Number.isFinite(parsed)) return '';
  try {
    const vnDay = vnDateOf(new Date(parsed).toISOString());
    return parseValidIsoDay(vnDay) ? vnDay : '';
  } catch {
    return '';
  }
}

function formatDayForLocale(day: unknown, locale: 'vi' | 'en'): string {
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
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs) || Math.abs(nowMs) > MAX_JS_DATE_MS) {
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
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) return null;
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
  if (!isValidTodayAgendaItem(item)) return false;
  switch (filter) {
    case 'all':
      return true;
    case 'unrecorded':
      return !hasRecordedMeeting(item.event);
    case 'recorded':
      return hasRecordedMeeting(item.event);
    case 'hasPrep':
      return item.brief.empty === false;
    default:
      return false;
  }
}

/** Computes live counts for TodayAgenda quick-filter pills in a single pass. */
export function countTodayAgendaItems(
  items: readonly { event: Pick<AgendaEvent, 'meetingId'>; brief: Pick<BriefFacts, 'empty'> }[],
): TodayAgendaCounts {
  if (!Array.isArray(items)) return { all: 0, unrecorded: 0, recorded: 0, hasPrep: 0 };
  let all = 0;
  let unrecorded = 0;
  let recorded = 0;
  let hasPrep = 0;
  for (const item of items) {
    if (!isValidTodayAgendaItem(item)) continue;
    all += 1;
    if (!hasRecordedMeeting(item.event)) unrecorded += 1;
    else recorded += 1;
    if (item.brief.empty === false) hasPrep += 1;
  }
  return { all, unrecorded, recorded, hasPrep };
}

/** Filters TodayAgenda items by status filter, returning a shallow copy on `'all'`. */
export function filterTodayAgendaItems<
  T extends { event: Pick<AgendaEvent, 'meetingId'>; brief: Pick<BriefFacts, 'empty'> },
>(items: readonly T[], filter: TodayAgendaFilter): T[] {
  if (!Array.isArray(items) || !isTodayAgendaFilter(filter)) return [];
  if (filter === 'all') return items.filter((item) => isValidTodayAgendaItem(item));
  return items.filter((item) => matchesTodayAgendaFilter(item, filter));
}

/** True when an upcoming event starts on the given Vietnam calendar day (`YYYY-MM-DD`). */
export function isAgendaEventToday(
  event: Pick<AgendaEvent, 'startsAt'>,
  todayDay: string = vietnamToday(),
): boolean {
  if (!isPlainRecord(event)) return false;
  if (typeof todayDay !== 'string' || !parseValidIsoDay(todayDay)) return false;
  const eventDay = safeVnDateFromIso(event.startsAt);
  return eventDay !== '' && eventDay === todayDay;
}

function normalizeLookupId(value: unknown): string {
  return cleanInline(value).toLowerCase();
}

function buildNormalizedAgendaIdSet(prepByAgendaId: ReadonlyMap<unknown, unknown>): ReadonlySet<string> {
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
  if (!isPlainRecord(event) || hasRecordedMeeting(event)) return false;
  const normalizedId = normalizeLookupId(event.id);
  return normalizedId !== '' && normalizedPrepIds.has(normalizedId);
}

// Single-event fallback check; batch count/filter helpers pre-build a normalized Set for O(N+M).
function hasUpcomingEventPrep(
  event: Pick<AgendaEvent, 'id' | 'meetingId'>,
  prepByAgendaId: ReadonlyMap<string, unknown>,
): boolean {
  if (!isPlainRecord(event) || !isReadableMap(prepByAgendaId) || hasRecordedMeeting(event)) {
    return false;
  }
  const normalizedId = normalizeLookupId(event.id);
  if (normalizedId === '') return false;
  if (
    prepByAgendaId.has(normalizedId) ||
    (typeof event.id === 'string' && prepByAgendaId.has(event.id))
  ) {
    return true;
  }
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
  if (!isPlainRecord(event)) return false;
  const trimmed = cleanInline(query);
  if (trimmed === '') return true;
  const cleanTitle = cleanInline(event.title);
  const service = typeof event.joinUrl === 'string' ? joinServiceFromUrl(event.joinUrl) : null;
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
  if (!isPlainRecord(event)) return false;
  switch (filter) {
    case 'all':
      return true;
    case 'today':
      return isAgendaEventToday(event, todayDay);
    case 'hasPrep':
      return hasUpcomingEventPrep(event, prepByAgendaId);
    case 'unrecorded':
      return !hasRecordedMeeting(event);
    default:
      return false;
  }
}

/** Computes live counts for UpcomingAgenda quick-filter pills in a single pass. */
export function countUpcomingAgendaItems(
  events: readonly Pick<AgendaEvent, 'id' | 'startsAt' | 'meetingId'>[],
  prepByAgendaId: ReadonlyMap<string, unknown>,
  todayDay: string = vietnamToday(),
): UpcomingAgendaCounts {
  if (!Array.isArray(events)) return { all: 0, today: 0, hasPrep: 0, unrecorded: 0 };
  let all = 0;
  let today = 0;
  let hasPrep = 0;
  let unrecorded = 0;
  const normalizedPrepIds =
    events.length > 0 && isReadableMap(prepByAgendaId) && prepByAgendaId.size > 0
      ? buildNormalizedAgendaIdSet(prepByAgendaId)
      : null;
  for (const event of events) {
    if (!isPlainRecord(event)) continue;
    all += 1;
    if (isAgendaEventToday(event, todayDay)) today += 1;
    if (normalizedPrepIds !== null && hasUpcomingEventPrepInSet(event, normalizedPrepIds)) {
      hasPrep += 1;
    }
    if (!hasRecordedMeeting(event)) unrecorded += 1;
  }
  return { all, today, hasPrep, unrecorded };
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
  if (!Array.isArray(events) || !isPlainRecord(options) || !isUpcomingAgendaFilter(options.filter)) {
    return [];
  }
  const query = options.query !== undefined ? cleanInline(options.query) : '';
  if (options.filter === 'all' && query === '') {
    return events.filter((event) => isPlainRecord(event));
  }
  const todayDay = options.todayDay !== undefined ? options.todayDay : vietnamToday();
  const prepMap = isReadableMap(options.prepByAgendaId) ? options.prepByAgendaId : EMPTY_PREP_MAP;
  const normalizedPrepIds =
    options.filter === 'hasPrep' && events.length > 0 && prepMap.size > 0
      ? buildNormalizedAgendaIdSet(prepMap)
      : null;
  return events.filter((event) => {
    if (!isPlainRecord(event)) return false;
    if (query !== '' && !matchesUpcomingAgendaSearch(event, query)) return false;
    if (options.filter === 'hasPrep') {
      return normalizedPrepIds !== null && hasUpcomingEventPrepInSet(event, normalizedPrepIds);
    }
    return matchesUpcomingAgendaFilter(event, options.filter, prepMap, todayDay);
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
  if (typeof pageKey !== 'string' || cleanInline(pageKey) === '') return false;
  if (!isPlainRecord(answer)) return false;
  return (
    answer.state === 'written' &&
    Array.isArray(answer.sentences) &&
    answer.sentences.length > 0 &&
    typeof answer.factsKey === 'string' &&
    answer.factsKey === pageKey
  );
}

function buildMemberLabelMap(members: readonly OpenActionMemberLike[]): Map<string, string> {
  const byUserId = new Map<string, string>();
  if (!Array.isArray(members)) return byUserId;
  for (const member of members) {
    if (!isPlainRecord(member)) continue;
    const key = normalizeLookupId(member.userId);
    if (key === '' || byUserId.has(key)) continue;
    const displayName = member.displayName !== null ? scrubUuidLabel(member.displayName) : '';
    const label = displayName !== '' ? displayName : scrubUuidLabel(member.email);
    if (label !== '') byUserId.set(key, label);
  }
  return byUserId;
}

function resolveBriefItemOwner(
  item: SeriesOpenItem,
  members: readonly OpenActionMemberLike[] | ReadonlyMap<string, string>,
): string {
  if (!isPlainRecord(item) || item.whoMoved === true) return '';
  if (typeof item.whoUserId === 'string' && item.whoUserId !== '') {
    const lookupKey = normalizeLookupId(item.whoUserId);
    if (lookupKey !== '') {
      if (isReadableMap(members)) {
        const label = members.get(lookupKey);
        if (typeof label === 'string') {
          const scrubbed = scrubUuidLabel(label);
          if (scrubbed !== '') return scrubbed;
        }
      } else if (Array.isArray(members)) {
        const found = members.find(
          (m) => isPlainRecord(m) && normalizeLookupId(m.userId) === lookupKey,
        );
        if (found) {
          const displayName = found.displayName !== null ? scrubUuidLabel(found.displayName) : '';
          const label = displayName !== '' ? displayName : scrubUuidLabel(found.email);
          if (label !== '') return label;
        }
      }
    }
    return scrubUuidLabel(item.who);
  }
  const safeOwner = briefItemOwner({
    who: typeof item.who === 'string' ? item.who : '',
    whoUserId: typeof item.whoUserId === 'string' ? item.whoUserId : null,
    assigneeSeat: typeof item.assigneeSeat === 'string' ? item.assigneeSeat : null,
    whoMoved: item.whoMoved === true,
  });
  return scrubUuidLabel(safeOwner);
}

function formatBriefOpenItem(
  n: number,
  item: SeriesOpenItem,
  locale: 'vi' | 'en',
  members: readonly OpenActionMemberLike[] | ReadonlyMap<string, string>,
): string {
  if (!isPlainRecord(item)) return '';
  const title = cleanMultiline(item.title);
  if (title === '') return '';
  const unassignedLabel = locale === 'en' ? 'Unassigned' : 'Chưa giao';
  const duePrefix = locale === 'en' ? 'Due' : 'Hạn';
  const meta: string[] = [];
  const owner = resolveBriefItemOwner(item, members);
  if (owner !== '') meta.push(owner);
  if (item.assigned === true) {
    if (item.taskStatus !== null && item.taskStatus !== undefined) {
      const statusText = lookupLabel(TASK_STATUS_LABELS[locale], item.taskStatus);
      if (statusText !== '') meta.push(statusText);
    }
  } else {
    meta.push(unassignedLabel);
  }
  const due =
    typeof item.due === 'string'
      ? safeVnDateFromIso(item.due)
      : typeof item.whenDate === 'string'
        ? item.whenDate
        : '';
  if (due !== '') {
    const formattedDue = formatDayForLocale(due, locale);
    if (formattedDue !== '') meta.push(`${duePrefix}: ${formattedDue}`);
  }
  return meta.length > 0 ? `- [${n}] ${title} (${meta.join(' | ')})` : `- [${n}] ${title}`;
}

function formatMoneyAmount(amount: unknown, currency: unknown): string {
  const cleanAmount = cleanInline(amount);
  if (cleanAmount === '' || !STRICT_DECIMAL_AMOUNT_RE.test(cleanAmount)) return '';
  const formatted = cleanInline(groupedAmount(cleanAmount));
  if (formatted === '') return '';
  const cleanCurrency = cleanInline(currency);
  return cleanCurrency !== '' ? `${formatted} ${cleanCurrency}` : formatted;
}

function safeIsoOrNullForBrief(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return Number.isFinite(safeParseIsoMs(value)) ? value : null;
}

function normalizeMoneyTotals(raw: unknown): Array<{ currency: string; amount: string }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ currency: string; amount: string }> = [];
  for (const entry of raw) {
    if (!isPlainRecord(entry)) continue;
    out.push({
      currency: typeof entry.currency === 'string' ? entry.currency : '',
      amount: typeof entry.amount === 'string' ? entry.amount : '',
    });
  }
  return out;
}

function normalizeBriefFacts(raw: unknown): BriefFacts | null {
  if (!isPlainRecord(raw) || raw.empty === true) return null;

  const previous = isPlainRecord(raw.previous)
    ? {
        meetingId: typeof raw.previous.meetingId === 'string' ? raw.previous.meetingId : '',
        title: typeof raw.previous.title === 'string' ? raw.previous.title : '',
        startedAt: typeof raw.previous.startedAt === 'string' ? raw.previous.startedAt : '',
      }
    : null;

  const decisions = Array.isArray(raw.decisions)
    ? raw.decisions.filter((d): d is string => typeof d === 'string')
    : [];

  const items: SeriesOpenItem[] = [];
  if (Array.isArray(raw.items)) {
    for (const entry of raw.items) {
      if (!isPlainRecord(entry)) continue;
      items.push({
        id: typeof entry.id === 'string' ? entry.id : '',
        title: typeof entry.title === 'string' ? entry.title : '',
        who: typeof entry.who === 'string' ? entry.who : '',
        whoUserId: typeof entry.whoUserId === 'string' ? entry.whoUserId : null,
        assigneeSeat: typeof entry.assigneeSeat === 'string' ? entry.assigneeSeat : null,
        ...(typeof entry.whoMoved === 'boolean' ? { whoMoved: entry.whoMoved } : {}),
        when: typeof entry.when === 'string' ? entry.when : '',
        whenDate: typeof entry.whenDate === 'string' ? entry.whenDate : null,
        assigned: entry.assigned === true,
        taskStatus:
          typeof entry.taskStatus === 'string'
            ? (entry.taskStatus as SeriesOpenItem['taskStatus'])
            : null,
        due: safeIsoOrNullForBrief(entry.due),
        ...(typeof entry.taskHidden === 'boolean' ? { taskHidden: entry.taskHidden } : {}),
      });
    }
  }

  const customer = isPlainRecord(raw.customer)
    ? {
        partyId: typeof raw.customer.partyId === 'string' ? raw.customer.partyId : '',
        name: typeof raw.customer.name === 'string' ? raw.customer.name : '',
      }
    : null;

  const deals: BriefFacts['deals'] = [];
  if (Array.isArray(raw.deals)) {
    for (const entry of raw.deals) {
      if (!isPlainRecord(entry)) continue;
      deals.push({
        id: typeof entry.id === 'string' ? entry.id : '',
        title: typeof entry.title === 'string' ? entry.title : '',
        stage: typeof entry.stage === 'string' ? entry.stage : '',
        amount: typeof entry.amount === 'string' ? entry.amount : null,
        expectedClose: typeof entry.expectedClose === 'string' ? entry.expectedClose : null,
      });
    }
  }

  let supplier: BriefFacts['supplier'] = null;
  if (isPlainRecord(raw.supplier)) {
    const recentBills: NonNullable<BriefFacts['supplier']>['recentBills'] = [];
    if (Array.isArray(raw.supplier.recentBills)) {
      for (const bill of raw.supplier.recentBills) {
        if (!isPlainRecord(bill)) continue;
        recentBills.push({
          id: typeof bill.id === 'string' ? bill.id : '',
          number: typeof bill.number === 'string' ? bill.number : '',
          date: typeof bill.date === 'string' ? bill.date : '',
          total: typeof bill.total === 'string' ? bill.total : '',
          currency: typeof bill.currency === 'string' ? bill.currency : '',
          paid: bill.paid === true,
        });
      }
    }
    supplier = {
      partyId: typeof raw.supplier.partyId === 'string' ? raw.supplier.partyId : '',
      payableCount: typeof raw.supplier.payableCount === 'number' ? raw.supplier.payableCount : 0,
      payableTotals: normalizeMoneyTotals(raw.supplier.payableTotals),
      omittedCurrencyCount:
        typeof raw.supplier.omittedCurrencyCount === 'number'
          ? raw.supplier.omittedCurrencyCount
          : 0,
      oldestPayableDate:
        typeof raw.supplier.oldestPayableDate === 'string' ? raw.supplier.oldestPayableDate : null,
      recentBills,
    };
  }

  let receivable: BriefFacts['receivable'] = null;
  if (isPlainRecord(raw.receivable)) {
    const recentInvoices: NonNullable<BriefFacts['receivable']>['recentInvoices'] = [];
    if (Array.isArray(raw.receivable.recentInvoices)) {
      for (const inv of raw.receivable.recentInvoices) {
        if (!isPlainRecord(inv)) continue;
        recentInvoices.push({
          id: typeof inv.id === 'string' ? inv.id : '',
          number: typeof inv.number === 'string' ? inv.number : '',
          issuedOn: typeof inv.issuedOn === 'string' ? inv.issuedOn : '',
          dueOn: typeof inv.dueOn === 'string' ? inv.dueOn : '',
          total: typeof inv.total === 'string' ? inv.total : '',
          currency: typeof inv.currency === 'string' ? inv.currency : '',
          status: (typeof inv.status === 'string'
            ? inv.status
            : '') as NonNullable<BriefFacts['receivable']>['recentInvoices'][number]['status'],
        });
      }
    }
    receivable = {
      partyId: typeof raw.receivable.partyId === 'string' ? raw.receivable.partyId : '',
      openCount: typeof raw.receivable.openCount === 'number' ? raw.receivable.openCount : 0,
      overdueCount:
        typeof raw.receivable.overdueCount === 'number' ? raw.receivable.overdueCount : 0,
      openTotals: normalizeMoneyTotals(raw.receivable.openTotals),
      overdueTotals: normalizeMoneyTotals(raw.receivable.overdueTotals),
      omittedCurrencyCount:
        typeof raw.receivable.omittedCurrencyCount === 'number'
          ? raw.receivable.omittedCurrencyCount
          : 0,
      oldestOverdueDate:
        typeof raw.receivable.oldestOverdueDate === 'string'
          ? raw.receivable.oldestOverdueDate
          : null,
      lastPaidDate:
        typeof raw.receivable.lastPaidDate === 'string' ? raw.receivable.lastPaidDate : null,
      recentInvoices,
    };
  }

  let sign: BriefFacts['sign'] = null;
  if (isPlainRecord(raw.sign)) {
    const contracts: NonNullable<BriefFacts['sign']>['contracts'] = [];
    if (Array.isArray(raw.sign.contracts)) {
      for (const contract of raw.sign.contracts) {
        if (!isPlainRecord(contract)) continue;
        contracts.push({
          id: typeof contract.id === 'string' ? contract.id : '',
          title: typeof contract.title === 'string' ? contract.title : '',
          status: (typeof contract.status === 'string'
            ? contract.status
            : '') as NonNullable<BriefFacts['sign']>['contracts'][number]['status'],
          signedCount: typeof contract.signedCount === 'number' ? contract.signedCount : 0,
          signerCount: typeof contract.signerCount === 'number' ? contract.signerCount : 0,
          expiresAt: safeIsoOrNullForBrief(contract.expiresAt),
          completedAt: safeIsoOrNullForBrief(contract.completedAt),
        });
      }
    }
    const obligations: NonNullable<BriefFacts['sign']>['obligations'] = [];
    if (Array.isArray(raw.sign.obligations)) {
      for (const obl of raw.sign.obligations) {
        if (!isPlainRecord(obl)) continue;
        const pendingItems: NonNullable<BriefFacts['sign']>['obligations'][number]['pendingItems'] =
          [];
        if (Array.isArray(obl.pendingItems)) {
          for (const pending of obl.pendingItems) {
            if (!isPlainRecord(pending)) continue;
            pendingItems.push({
              id: typeof pending.id === 'string' ? pending.id : '',
              title: typeof pending.title === 'string' ? pending.title : '',
              dueDate: typeof pending.dueDate === 'string' ? pending.dueDate : null,
              overdue: pending.overdue === true,
            });
          }
        }
        obligations.push({
          envelopeId: typeof obl.envelopeId === 'string' ? obl.envelopeId : '',
          title: typeof obl.title === 'string' ? obl.title : '',
          expiryDate: typeof obl.expiryDate === 'string' ? obl.expiryDate : null,
          renewalNoticeDate:
            typeof obl.renewalNoticeDate === 'string' ? obl.renewalNoticeDate : null,
          autoRenew: obl.autoRenew === true,
          contractValue: typeof obl.contractValue === 'string' ? obl.contractValue : null,
          currency: typeof obl.currency === 'string' ? obl.currency : '',
          pendingCount: typeof obl.pendingCount === 'number' ? obl.pendingCount : 0,
          overdueCount: typeof obl.overdueCount === 'number' ? obl.overdueCount : 0,
          pendingItems,
        });
      }
    }
    sign = {
      partyId: typeof raw.sign.partyId === 'string' ? raw.sign.partyId : '',
      contracts,
      obligations,
    };
  }

  return {
    previous,
    decisions,
    items,
    customer,
    deals,
    supplier,
    receivable,
    sign,
    empty: false,
  };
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
  const safeFacts = normalizeBriefFacts(facts);
  if (safeFacts === null) return '';
  let lines: BriefLine[];
  try {
    lines = briefLines(safeFacts);
  } catch {
    return '';
  }
  if (lines.length === 0) return '';

  const safeOptions: FormatBriefPrepOptions = isPlainRecord(options)
    ? (options as FormatBriefPrepOptions)
    : {};
  const locale: 'vi' | 'en' = safeOptions.locale === 'en' ? 'en' : 'vi';
  const members = Array.isArray(safeOptions.members) ? safeOptions.members : [];
  const pageKey = factsKeyOf(lines.map((line) => line.text));
  const ofKind = (kind: BriefLine['kind']) => lines.filter((line) => line.kind === kind);

  const headingBase = locale === 'en' ? 'Prepare for the meeting' : 'Chuẩn bị cho buổi họp';
  const cleanTitle = safeOptions.eventTitle ? cleanInline(safeOptions.eventTitle) : '';
  const headerLines = [cleanTitle !== '' ? `${headingBase}: ${cleanTitle}` : headingBase];

  if (safeFacts.previous) {
    const prevTitle = cleanInline(safeFacts.previous.title);
    const prevDate = formatDayForLocale(safeFacts.previous.startedAt, locale);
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

  if (isBriefAnswerFresh(safeOptions.vyAnswer, pageKey)) {
    const vyHeading = locale === 'en' ? 'Vy summary (draft):' : 'Vy tóm tắt (bản nháp):';
    const citePrefix = locale === 'en' ? 'Based on' : 'Căn cứ';
    const vyLines = safeOptions.vyAnswer.sentences.flatMap((s) => {
      if (!isPlainRecord(s)) return [];
      if (cleanInline(s.text) === '') return [];
      const validFacts = normalizeCitationFacts(s.facts, lines.length);
      if (validFacts.length === 0) return [];
      const text = cleanMultiline(s.text);
      return text !== '' ? [`- ${text} (${citePrefix}: ${validFacts.join(', ')})`] : [];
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
      const text = safeFacts.decisions[index];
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
      const item = safeFacts.items[index];
      if (!item) return [];
      const lineText = formatBriefOpenItem(line.n, item, locale, memberLabels);
      return lineText !== '' ? [lineText] : [];
    });
    if (formatted.length > 0) sections.push([heading, ...formatted].join('\n'));
  }

  const dealLines = ofKind('deal');
  if (dealLines.length > 0) {
    const customerName = safeFacts.customer ? cleanInline(safeFacts.customer.name) : '';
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
      const deal = safeFacts.deals[index];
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
  if (safeFacts.supplier !== null && (supplierPayable.length > 0 || supplierBills.length > 0)) {
    const customerName = safeFacts.customer ? cleanInline(safeFacts.customer.name) : '';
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
      const totals = safeFacts.supplier.payableTotals
        .map((total) => formatMoneyAmount(total.amount, total.currency))
        .filter((t) => t !== '')
        .join(', ');
      const omitted = normalizeCount(safeFacts.supplier.omittedCurrencyCount);
      const payableCount = normalizeCount(safeFacts.supplier.payableCount);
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
      if (safeFacts.supplier.oldestPayableDate !== null) {
        const sinceDate = formatDayForLocale(safeFacts.supplier.oldestPayableDate, locale);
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
      const bill = safeFacts.supplier.recentBills[index];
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
  if (safeFacts.receivable !== null && (receivableOpen.length > 0 || receivableInvoices.length > 0)) {
    const customerName = safeFacts.customer ? cleanInline(safeFacts.customer.name) : '';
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
      const totals = safeFacts.receivable.openTotals
        .map((total) => formatMoneyAmount(total.amount, total.currency))
        .filter((t) => t !== '')
        .join(', ');
      const omitted = normalizeCount(safeFacts.receivable.omittedCurrencyCount);
      const openCount = normalizeCount(safeFacts.receivable.openCount);
      const overdueCount = normalizeCount(safeFacts.receivable.overdueCount);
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
      if (overdueCount > 0 && safeFacts.receivable.overdueTotals.length > 0) {
        const overdueTotals = safeFacts.receivable.overdueTotals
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
      const inv = safeFacts.receivable.recentInvoices[index];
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
  if (safeFacts.sign !== null && (signContracts.length > 0 || signObligations.length > 0)) {
    const customerName = safeFacts.customer ? cleanInline(safeFacts.customer.name) : '';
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
      const contract = safeFacts.sign.contracts[index];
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
      const obl = safeFacts.sign.obligations[index];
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
  if (!isPlainRecord(item)) return '';
  const safeOptions: FormatUpcomingPrepOptions = isPlainRecord(options)
    ? (options as FormatUpcomingPrepOptions)
    : {};
  const locale: 'vi' | 'en' = safeOptions.locale === 'en' ? 'en' : 'vi';
  const rawDecisions = Array.isArray(item.decisions) ? item.decisions : [];
  const decisions = rawDecisions
    .map(cleanMultiline)
    .filter((d) => d !== '')
    .slice(0, AGENDA_PREP_DECISIONS_MAX);
  const rawActions = Array.isArray(item.openActions) ? item.openActions : [];
  const openActions = rawActions
    .flatMap((action) => {
      if (!isPlainRecord(action)) return [];
      const title = cleanMultiline(action.title);
      if (title === '') return [];
      const due =
        action.dueDate !== null && action.dueDate !== undefined
          ? formatDayForLocale(action.dueDate, locale)
          : '';
      return [{ title, due }];
    })
    .slice(0, AGENDA_PREP_ACTIONS_MAX);

  if (decisions.length === 0 && openActions.length === 0) return '';

  const headingBase = locale === 'en' ? 'Prepare for the meeting' : 'Chuẩn bị cho buổi họp';
  const cleanTitle = safeOptions.eventTitle ? cleanInline(safeOptions.eventTitle) : '';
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
