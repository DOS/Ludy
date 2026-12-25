// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic pure view-model and self-contained VI/EN copy for the Web Meetings Hub
// Daily Ritual Bar ("Hom nay & Viec sau hop", issue #12634, Initiative 4F-3).
// Operates strictly on already-loaded member data; zero extra RPCs, 100% functional with AI off,
// and Vy remains the sole conversational assistant.
import type {
  AgendaEvent,
  BriefFacts,
  MeetingListItem,
  MeetingsTodayFacts,
  MeetingsTodayItem,
} from '@ludy/kernel-contract';
import {
  getAgendaTimeStatus,
  isAgendaEventToday,
  vietnamDayForMs,
} from './meeting-prep-copy.ts';

export const DAILY_RITUAL_MAX_TODAY_ITEMS = 3;
export const DAILY_RITUAL_RECORD_TITLE_MAX_CODE_POINTS = 200;
export const DAILY_RITUAL_BRIEF_DECISIONS_MAX = 3;
export const DAILY_RITUAL_BRIEF_ITEMS_MAX = 3;
export const DAILY_RITUAL_BRIEF_DEALS_MAX = 3;

export type DailyRitualLocale = 'vi' | 'en';
export type DailyRitualTimeBadge = 'in_progress' | 'starting_soon' | 'today';

export interface DailyRitualBriefAction {
  readonly title: string;
  readonly due: string | null;
}

export interface DailyRitualBriefDeal {
  readonly title: string;
  readonly stage: string;
  readonly amount: string | null;
}

export interface DailyRitualBriefPreview {
  readonly previousTitle: string | null;
  readonly customerName: string | null;
  readonly decisions: readonly string[];
  readonly openItems: readonly DailyRitualBriefAction[];
  readonly deals: readonly DailyRitualBriefDeal[];
  readonly hasAdditionalContext: boolean;
  readonly hasContent: boolean;
  readonly omittedCount: number;
}

export interface DailyRitualTodayItem {
  readonly agendaId: string;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly displayTitle: string;
  readonly recordTitleParam: string;
  readonly statusBadge: DailyRitualTimeBadge;
  readonly isEnded: boolean;
  readonly recordedMeetingId: string | null;
  readonly brief: DailyRitualBriefPreview | null;
}

export interface MeetingsDailyRitualUpcomingInput {
  readonly enabled: boolean;
  readonly events: readonly AgendaEvent[];
  readonly more?: boolean | undefined;
}

export interface BuildMeetingsDailyRitualInput {
  readonly todayFacts: MeetingsTodayFacts | null | undefined;
  readonly upcomingAgenda: MeetingsDailyRitualUpcomingInput | null | undefined;
  readonly meetings: readonly (Pick<MeetingListItem, 'id' | 'openActionCount'> | null | undefined)[] | null | undefined;
  readonly serverTotalOpenActions?: number | null | undefined;
  readonly canConnectCalendar?: boolean | undefined;
  readonly nowMs?: number | undefined;
  readonly maxTodayItems?: number | undefined;
}

export interface MeetingsDailyRitualSummary {
  readonly visible: boolean;
  readonly calendarEnabled: boolean | null;
  readonly showCalendarSetupPrompt: boolean;
  readonly todayItems: readonly DailyRitualTodayItem[];
  readonly totalTodayCount: number;
  readonly unrecordedTodayCount: number;
  readonly displayOpenActionsCount: number;
  readonly serverTotalOpenActions: number | null;
  readonly loadedOpenActionsCount: number;
  readonly loadedOpenMeetingsCount: number;
  readonly hasMoreServerOpenActions: boolean;
}

export interface MeetingsDailyRitualCopy {
  readonly regionLabel: string;
  readonly heading: string;
  readonly todayListLabel: string;
  readonly statusLabels: Readonly<Record<DailyRitualTimeBadge, string>>;
  readonly recordNow: string;
  readonly openMeeting: string;
  readonly showBriefPreview: string;
  readonly hideBriefPreview: string;
  readonly viewTodaySchedule: string;
  readonly openActionsCount: (count: number) => string;
  readonly loadedOpenMeetingsCount: (count: number, hasMoreServer: boolean) => string;
  readonly filterOpenActions: string;
  readonly openActionsQueue: string;
  readonly setupPromptText: string;
  readonly setupPromptLink: string;
  readonly untitledMeeting: string;
  readonly briefPreviousPrefix: (title: string) => string;
  readonly briefCustomerPrefix: (name: string) => string;
  readonly briefDecisionsHeading: string;
  readonly briefOpenItemsHeading: string;
  readonly briefDealsHeading: string;
  readonly briefDuePrefix: (date: string) => string;
  readonly briefAdditionalContextNote: string;
  readonly briefMoreNote: (count: number) => string;
  readonly todayOverflowNote: (shown: number, total: number) => string;
}

const DAILY_RITUAL_COPY: Readonly<Record<DailyRitualLocale, MeetingsDailyRitualCopy>> = {
  vi: {
    regionLabel: 'Hôm nay và Việc sau họp',
    heading: 'Hôm nay & Việc sau họp',
    todayListLabel: 'Cuộc họp hôm nay',
    statusLabels: {
      in_progress: 'Đang diễn ra',
      starting_soon: 'Sắp bắt đầu',
      today: 'Hôm nay',
    },
    recordNow: 'Ghi âm ngay',
    openMeeting: 'Mở cuộc họp',
    showBriefPreview: 'Xem tóm tắt trước họp',
    hideBriefPreview: 'Ẩn tóm tắt trước họp',
    viewTodaySchedule: 'Xem lịch hôm nay',
    openActionsCount: (count) => `${count} việc sau họp đang mở`,
    loadedOpenMeetingsCount: (count, hasMoreServer) =>
      hasMoreServer ? `${count}+ cuộc họp còn việc mở` : `${count} cuộc họp còn việc mở`,
    filterOpenActions: 'Lọc cuộc họp có việc mở',
    openActionsQueue: 'Mở hàng đợi việc sau họp',
    setupPromptText: 'Chưa bật lịch họp hôm nay. Kết nối lịch để chuẩn bị trước họp và ghi âm chỉ với 1 nhấn.',
    setupPromptLink: 'Kết nối lịch',
    untitledMeeting: 'Cuộc họp chưa đặt tên',
    briefPreviousPrefix: (title) => `Kỳ trước: ${title}`,
    briefCustomerPrefix: (name) => `Khách hàng: ${name}`,
    briefDecisionsHeading: 'Quyết định kỳ trước',
    briefOpenItemsHeading: 'Việc còn mở',
    briefDealsHeading: 'Cơ hội đang mở',
    briefDuePrefix: (date) => `Hạn ${date}`,
    briefAdditionalContextNote: 'Có thêm thông tin công nợ, nhà cung cấp hoặc eSign ở tab Hôm nay.',
    briefMoreNote: (count) => `Còn thêm ${count} mục trong bản tóm tắt đầy đủ.`,
    todayOverflowNote: (shown, total) => `Hiển thị ${shown}/${total} cuộc họp hôm nay.`,
  },
  en: {
    regionLabel: 'Today and Follow-ups',
    heading: 'Today & Follow-ups',
    todayListLabel: "Today's meetings",
    statusLabels: {
      in_progress: 'In progress',
      starting_soon: 'Starting soon',
      today: 'Today',
    },
    recordNow: 'Record now',
    openMeeting: 'Open meeting',
    showBriefPreview: 'Preview pre-meeting brief',
    hideBriefPreview: 'Hide pre-meeting brief',
    viewTodaySchedule: "View today's schedule",
    openActionsCount: (count) => `${count} open follow-up${count === 1 ? '' : 's'}`,
    loadedOpenMeetingsCount: (count, hasMoreServer) =>
      hasMoreServer
        ? `${count}+ meetings with open follow-ups`
        : `${count} meeting${count === 1 ? '' : 's'} with open follow-ups`,
    filterOpenActions: 'Filter open follow-ups',
    openActionsQueue: 'Open follow-up queue',
    setupPromptText: "Today's calendar is off. Connect your calendar for 1-click meeting prep and recording.",
    setupPromptLink: 'Connect calendar',
    untitledMeeting: 'Untitled meeting',
    briefPreviousPrefix: (title) => `Previous: ${title}`,
    briefCustomerPrefix: (name) => `Customer: ${name}`,
    briefDecisionsHeading: 'Prior decisions',
    briefOpenItemsHeading: 'Open action items',
    briefDealsHeading: 'Open deals',
    briefDuePrefix: (date) => `Due ${date}`,
    briefAdditionalContextNote: 'Additional payable, receivable, or eSign context is available in the Today tab.',
    briefMoreNote: (count) => `${count} more item${count === 1 ? '' : 's'} in the full brief.`,
    todayOverflowNote: (shown, total) => `Showing ${shown} of ${total} meetings today.`,
  },
};

const BIDI_AND_INVISIBLE_RE = /[\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180E\u2800\u3164\uFFA0]+/gu;
const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DECIMAL_MONEY_RE = /^-?\d+(?:\.\d+)?$/;

export function resolveDailyRitualLocale(raw: string | null | undefined): DailyRitualLocale {
  return raw === 'en' ? 'en' : 'vi';
}

export function getMeetingsDailyRitualCopy(locale: DailyRitualLocale): MeetingsDailyRitualCopy {
  return locale === 'en' ? DAILY_RITUAL_COPY.en : DAILY_RITUAL_COPY.vi;
}

/** Strips lone surrogates, control/BiDi/invisible chars, normalizes NFC, and collapses whitespace. */
export function sanitizeDailyRitualText(raw: unknown): string {
  if (typeof raw !== 'string' || raw === '') return '';
  return raw
    .replace(/\p{Cs}+/gu, '')
    .normalize('NFC')
    .replace(/[\r\n\t\v\f\u0085\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/\p{Cc}+/gu, '')
    .replace(BIDI_AND_INVISIBLE_RE, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

/** Sanitizes a title and caps it cleanly by Unicode code points (default 200) for URL search params. */
export function sanitizeDailyRitualRecordTitle(
  raw: unknown,
  maxCodePoints: number = DAILY_RITUAL_RECORD_TITLE_MAX_CODE_POINTS,
): string {
  const limit =
    typeof maxCodePoints === 'number' && Number.isFinite(maxCodePoints) && maxCodePoints > 0
      ? Math.floor(maxCodePoints)
      : 0;
  if (limit === 0) return '';
  const cleaned = sanitizeDailyRitualText(raw);
  if (cleaned === '') return '';
  const codePoints = Array.from(cleaned);
  return codePoints.length > limit ? codePoints.slice(0, limit).join('').trim() : cleaned;
}

export function isSafeDailyRitualRouteId(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  return (
    trimmed !== '' &&
    trimmed !== '.' &&
    trimmed !== '..' &&
    !/[\s/?#%\\\p{Cc}\p{Cf}]/u.test(trimmed)
  );
}

function clampNonNegativeInt(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return null;
  return Math.min(Math.floor(raw), Number.MAX_SAFE_INTEGER);
}

function parseIsoMs(raw: unknown): number {
  if (typeof raw !== 'string') return Number.NaN;
  const trimmed = raw.trim();
  if (trimmed === '') return Number.NaN;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

function isRealIsoDay(value: string): boolean {
  const match = ISO_DAY_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const utc = new Date(0);
  utc.setUTCFullYear(year, month - 1, day);
  return (
    !Number.isNaN(utc.getTime()) &&
    utc.getUTCFullYear() === year &&
    utc.getUTCMonth() === month - 1 &&
    utc.getUTCDate() === day
  );
}

function sanitizeIsoDay(raw: unknown): string | null {
  const cleaned = sanitizeDailyRitualText(raw);
  if (cleaned === '') return null;
  if (isRealIsoDay(cleaned)) return cleaned;
  // SeriesOpenItem.due is a live task TIMESTAMPTZ string (e.g. '2026-12-25T17:00:00.000Z').
  // Convert valid ISO-8601 instants to their Vietnam (UTC+7) calendar day.
  if (cleaned.includes('T') || cleaned.includes('t')) {
    const ms = parseIsoMs(cleaned);
    if (Number.isFinite(ms)) return vietnamDayForMs(ms);
  }
  return null;
}

function resolveBriefItemDue(due: unknown, whenDate: unknown): string | null {
  return sanitizeIsoDay(due) ?? sanitizeIsoDay(whenDate);
}

function sanitizeDecimalAmount(raw: unknown): string | null {
  const cleaned = sanitizeDailyRitualText(raw);
  return cleaned !== '' && DECIMAL_MONEY_RE.test(cleaned) ? cleaned : null;
}

function buildBriefPreview(brief: BriefFacts | null | undefined): DailyRitualBriefPreview | null {
  if (!brief || typeof brief !== 'object' || brief.empty === true) return null;

  const previousTitle =
    brief.previous && typeof brief.previous === 'object'
      ? sanitizeDailyRitualText(brief.previous.title) || null
      : null;
  const customerName =
    brief.customer && typeof brief.customer === 'object'
      ? sanitizeDailyRitualText(brief.customer.name) || null
      : null;

  const allDecisions: string[] = [];
  if (Array.isArray(brief.decisions)) {
    for (const rawDecision of brief.decisions) {
      const cleaned = sanitizeDailyRitualText(rawDecision);
      if (cleaned !== '') allDecisions.push(cleaned);
    }
  }
  const decisions = allDecisions.slice(0, DAILY_RITUAL_BRIEF_DECISIONS_MAX);

  const allOpenItems: DailyRitualBriefAction[] = [];
  if (Array.isArray(brief.items)) {
    for (const rawItem of brief.items) {
      if (!rawItem || typeof rawItem !== 'object') continue;
      const title = sanitizeDailyRitualText(rawItem.title);
      if (title === '') continue;
      const due = resolveBriefItemDue(rawItem.due, rawItem.whenDate);
      allOpenItems.push({ title, due });
    }
  }
  const openItems = allOpenItems.slice(0, DAILY_RITUAL_BRIEF_ITEMS_MAX);

  const allDeals: DailyRitualBriefDeal[] = [];
  if (Array.isArray(brief.deals)) {
    for (const rawDeal of brief.deals) {
      if (!rawDeal || typeof rawDeal !== 'object') continue;
      const title = sanitizeDailyRitualText(rawDeal.title);
      if (title === '') continue;
      const stage = sanitizeDailyRitualText(rawDeal.stage);
      const amount = sanitizeDecimalAmount(rawDeal.amount);
      allDeals.push({ title, stage, amount });
    }
  }
  const deals = allDeals.slice(0, DAILY_RITUAL_BRIEF_DEALS_MAX);

  const hasAdditionalContext = Boolean(
    brief.supplier !== null && brief.supplier !== undefined
      ? true
      : brief.receivable !== null && brief.receivable !== undefined
        ? true
        : brief.sign !== null && brief.sign !== undefined,
  );
  const hasContent =
    decisions.length > 0 || openItems.length > 0 || deals.length > 0 || hasAdditionalContext;
  if (!hasContent) return null;

  const extraLocal =
    Math.max(0, allDecisions.length - decisions.length) +
    Math.max(0, allOpenItems.length - openItems.length) +
    Math.max(0, allDeals.length - deals.length);
  const omittedServer =
    (clampNonNegativeInt(brief.omitted?.decisions) ?? 0) +
    (clampNonNegativeInt(brief.omitted?.items) ?? 0) +
    (brief.omitted?.moreDeals === true ? 1 : 0);

  return {
    previousTitle,
    customerName,
    decisions,
    openItems,
    deals,
    hasAdditionalContext,
    hasContent,
    omittedCount: extraLocal + omittedServer,
  };
}

interface CandidateTodayEntry {
  readonly event: AgendaEvent;
  readonly brief: BriefFacts | null;
}

const DAILY_RITUAL_MAX_MEETING_DURATION_MS = 12 * 60 * 60 * 1000;

function isTodayOrInProgressEvent(event: AgendaEvent, todayDay: string, nowMs: number): boolean {
  if (isAgendaEventToday(event, todayDay)) return true;
  const startMs = parseIsoMs(event.startsAt);
  const endMs = parseIsoMs(event.endsAt);
  return Number.isFinite(startMs) && Number.isFinite(endMs) && startMs <= nowMs && endMs > nowMs;
}

function isMeetingLikeUpcomingEvent(event: AgendaEvent): boolean {
  const hasMeetingSignal =
    (typeof event.joinUrl === 'string' && event.joinUrl.trim() !== '') ||
    (typeof event.invitees === 'number' && Number.isFinite(event.invitees) && event.invitees > 0);
  if (!hasMeetingSignal) return false;
  const startMs = parseIsoMs(event.startsAt);
  const endMs = parseIsoMs(event.endsAt);
  return (
    Number.isFinite(startMs) &&
    Number.isFinite(endMs) &&
    endMs > startMs &&
    endMs - startMs <= DAILY_RITUAL_MAX_MEETING_DURATION_MS
  );
}

function collectTodayCandidates(
  todayFacts: MeetingsTodayFacts | null | undefined,
  upcomingAgenda: MeetingsDailyRitualUpcomingInput | null | undefined,
  todayDay: string,
  nowMs: number,
): { calendarEnabled: boolean | null; entries: readonly CandidateTodayEntry[] } {
  const calendarEnabled =
    todayFacts !== undefined && todayFacts !== null
      ? Boolean(todayFacts.enabled)
      : upcomingAgenda !== undefined && upcomingAgenda !== null
        ? Boolean(upcomingAgenda.enabled)
        : null;

  if (todayFacts?.enabled === true && Array.isArray(todayFacts.items)) {
    const entries: CandidateTodayEntry[] = [];
    for (const item of todayFacts.items as readonly MeetingsTodayItem[]) {
      if (!item || typeof item !== 'object' || !item.event || typeof item.event !== 'object') continue;
      if (!isTodayOrInProgressEvent(item.event, todayDay, nowMs)) continue;
      entries.push({ event: item.event, brief: item.brief ?? null });
    }
    return { calendarEnabled: true, entries };
  }

  if (upcomingAgenda?.enabled === true && Array.isArray(upcomingAgenda.events)) {
    const entries: CandidateTodayEntry[] = [];
    for (const event of upcomingAgenda.events) {
      if (!event || typeof event !== 'object') continue;
      if (!isTodayOrInProgressEvent(event, todayDay, nowMs)) continue;
      if (!isMeetingLikeUpcomingEvent(event)) continue;
      entries.push({ event, brief: null });
    }
    return { calendarEnabled: true, entries };
  }

  return { calendarEnabled, entries: [] };
}

function priorityBucket(statusBadge: DailyRitualTimeBadge, isEnded: boolean, isRecorded: boolean): number {
  if (statusBadge === 'in_progress') return isRecorded ? 1 : 0;
  if (statusBadge === 'starting_soon') return isRecorded ? 3 : 2;
  if (!isEnded) return isRecorded ? 5 : 4;
  return isRecorded ? 7 : 6;
}

/**
 * Builds the calm Web Daily Ritual Bar state from already-loaded today/upcoming agenda
 * queries, loaded meetings list, and server-wide open action count.
 */
export function buildMeetingsDailyRitual(
  input: BuildMeetingsDailyRitualInput,
): MeetingsDailyRitualSummary {
  const nowMs =
    typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  const maxTodayItems =
    typeof input.maxTodayItems === 'number' &&
    Number.isFinite(input.maxTodayItems) &&
    input.maxTodayItems > 0
      ? Math.floor(input.maxTodayItems)
      : DAILY_RITUAL_MAX_TODAY_ITEMS;
  const todayDay = vietnamDayForMs(nowMs);

  const { calendarEnabled, entries } = collectTodayCandidates(
    input.todayFacts,
    input.upcomingAgenda,
    todayDay,
    nowMs,
  );

  const seenIds = new Set<string>();
  const scored: Array<{
    item: DailyRitualTodayItem;
    bucket: number;
    startMs: number;
  }> = [];
  let unrecordedTodayCount = 0;

  for (const entry of entries) {
    const rawId = typeof entry.event.id === 'string' ? entry.event.id.trim() : '';
    if (!isSafeDailyRitualRouteId(rawId)) continue;
    const dedupeKey = rawId.toLowerCase();
    if (seenIds.has(dedupeKey)) continue;
    seenIds.add(dedupeKey);

    const startsAt = typeof entry.event.startsAt === 'string' ? entry.event.startsAt : '';
    const endsAt = typeof entry.event.endsAt === 'string' ? entry.event.endsAt : '';
    const startMs = parseIsoMs(startsAt);
    const endMs = parseIsoMs(endsAt);
    const isEnded = Number.isFinite(endMs) && endMs <= nowMs;
    const rawTimeStatus = getAgendaTimeStatus(startsAt, endsAt, nowMs);
    const statusBadge: DailyRitualTimeBadge =
      rawTimeStatus === 'in_progress'
        ? 'in_progress'
        : rawTimeStatus === 'starting_soon'
          ? 'starting_soon'
          : 'today';

    const recordedMeetingId = isSafeDailyRitualRouteId(entry.event.meetingId)
      ? entry.event.meetingId.trim()
      : null;
    if (recordedMeetingId === null) {
      unrecordedTodayCount += 1;
    }

    const displayTitle = sanitizeDailyRitualText(entry.event.title);
    const recordTitleParam = sanitizeDailyRitualRecordTitle(entry.event.title);
    const brief = buildBriefPreview(entry.brief);

    scored.push({
      item: {
        agendaId: rawId,
        startsAt,
        endsAt,
        displayTitle,
        recordTitleParam,
        statusBadge,
        isEnded,
        recordedMeetingId,
        brief,
      },
      bucket: priorityBucket(statusBadge, isEnded, recordedMeetingId !== null),
      startMs: Number.isFinite(startMs) ? startMs : Number.POSITIVE_INFINITY,
    });
  }

  scored.sort((a, b) => {
    if (a.bucket !== b.bucket) return a.bucket - b.bucket;
    if (a.startMs !== b.startMs) return a.startMs - b.startMs;
    return a.item.agendaId.localeCompare(b.item.agendaId);
  });

  const todayItems = scored.slice(0, maxTodayItems).map((entry) => entry.item);
  const totalTodayCount = scored.length;

  let loadedOpenMeetingsCount = 0;
  let loadedOpenActionsCount = 0;
  if (Array.isArray(input.meetings)) {
    for (const meeting of input.meetings) {
      if (!meeting || typeof meeting !== 'object') continue;
      const count = clampNonNegativeInt(meeting.openActionCount);
      if (count !== null && count > 0) {
        loadedOpenMeetingsCount += 1;
        loadedOpenActionsCount += count;
      }
    }
  }

  const serverTotalOpenActions = clampNonNegativeInt(input.serverTotalOpenActions);
  const displayOpenActionsCount =
    serverTotalOpenActions !== null ? serverTotalOpenActions : loadedOpenActionsCount;
  const hasMoreServerOpenActions =
    serverTotalOpenActions !== null && serverTotalOpenActions > loadedOpenActionsCount;

  const canConnectCalendar = input.canConnectCalendar !== false;
  const showCalendarSetupPrompt =
    calendarEnabled === false &&
    canConnectCalendar &&
    serverTotalOpenActions !== null &&
    displayOpenActionsCount === 0 &&
    todayItems.length === 0;
  const visible =
    todayItems.length > 0 || displayOpenActionsCount > 0 || showCalendarSetupPrompt;

  return {
    visible,
    calendarEnabled,
    showCalendarSetupPrompt,
    todayItems,
    totalTodayCount,
    unrecordedTodayCount,
    displayOpenActionsCount,
    serverTotalOpenActions,
    loadedOpenActionsCount,
    loadedOpenMeetingsCount,
    hasMoreServerOpenActions,
  };
}
