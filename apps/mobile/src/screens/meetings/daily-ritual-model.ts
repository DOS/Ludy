// SPDX-License-Identifier: AGPL-3.0-only
// Pure Hermes-safe Daily Meeting Ritual model for Mobile MeetingsListScreen (#12634, Initiative 4F-3).
// Zero Unicode property escapes, zero regex lookbehinds, zero extra RPCs, 100% AI-off.
// Reuses sanitizeHermesDisplayLine and derives offline follow-up counts from preserved cache fields (#12602).

import type { Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import type {
  MeetingListItem,
  MeetingsTodayFacts,
  MeetingsTodayItem,
  UpcomingAgendaEvent,
} from './model.ts';

const VN_OFFSET_MS = 7 * 60 * 60 * 1000;
const STARTING_SOON_WINDOW_MS = 15 * 60_000;
const MAX_DISPLAY_TITLE_LEN = 120;

export type MobileDailyRitualStatus = 'in_progress' | 'starting_soon' | 'today';

export interface MobileDailyRitualNextMeeting {
  readonly agendaId: string;
  readonly event: UpcomingAgendaEvent;
  readonly title: string;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly status: MobileDailyRitualStatus;
  readonly recordedMeetingId: string | null;
  readonly isPendingUpload: boolean;
  readonly canRecordNow: boolean;
  readonly canOpenBrief: boolean;
  readonly briefDecisionsCount: number;
  readonly briefOpenItemsCount: number;
  readonly briefDealsCount: number;
}

export interface BuildMobileDailyRitualInput {
  readonly today: MeetingsTodayFacts | null | undefined;
  readonly upcomingEvents?: readonly UpcomingAgendaEvent[] | null | undefined;
  readonly openActionsTotal: number | null | undefined;
  readonly displayedItems: readonly MeetingListItem[] | null | undefined;
  readonly role: OrgRole;
  readonly isOffline: boolean;
  readonly isBlocked: boolean;
  readonly isRecordingActive: boolean;
  readonly hasMoreMeetings?: boolean | undefined;
  readonly pendingAgendaIds?: ReadonlySet<string> | undefined;
  readonly searchQuery?: string | undefined;
  readonly nowMs?: number | undefined;
}

export interface MobileDailyRitualModel {
  readonly visible: boolean;
  readonly todayTotalCount: number;
  readonly todayRemainingUnrecordedCount: number;
  readonly nextMeeting: MobileDailyRitualNextMeeting | null;
  readonly followUpCount: number;
  readonly followUpMeetingsCount: number;
  readonly followUpSource: 'server' | 'loaded' | 'offline-cache';
  readonly hasMoreFollowUpPages: boolean;
  readonly canOpenActionsTab: boolean;
}

export interface MobileDailyRitualCopy {
  readonly heading: string;
  readonly remainingUnrecorded: (count: number) => string;
  readonly statusLabels: Readonly<Record<MobileDailyRitualStatus, string>>;
  readonly recordNow: string;
  readonly recordNowA11y: (title: string) => string;
  readonly openMeeting: string;
  readonly openMeetingA11y: (title: string) => string;
  readonly viewBrief: string;
  readonly viewBriefA11y: (title: string) => string;
  readonly pendingUploadBadge: string;
  readonly followUpPill: (count: number) => string;
  readonly followUpLoadedPill: (count: number, hasMore: boolean) => string;
  readonly followUpOfflinePill: (count: number) => string;
  readonly openActionsTab: string;
  readonly filterNeedsAction: string;
  readonly briefCue: (decisions: number, openItems: number, deals: number) => string | null;
  readonly untitledMeeting: string;
}

const MOBILE_DAILY_RITUAL_COPY: Readonly<Record<Locale, MobileDailyRitualCopy>> = {
  vi: {
    heading: 'Hôm nay & Việc sau họp',
    remainingUnrecorded: (count) => `${count} cuộc họp hôm nay chưa ghi`,
    statusLabels: {
      in_progress: 'Đang diễn ra',
      starting_soon: 'Sắp bắt đầu',
      today: 'Hôm nay',
    },
    recordNow: 'Ghi ngay',
    recordNowA11y: (title) => `Ghi âm ngay cuộc họp ${title}`,
    openMeeting: 'Mở cuộc họp',
    openMeetingA11y: (title) => `Mở cuộc họp ${title}`,
    viewBrief: 'Xem tóm tắt',
    viewBriefA11y: (title) => `Xem tóm tắt trước họp cho ${title}`,
    pendingUploadBadge: 'Đang chờ tải lên',
    followUpPill: (count) => `${count} việc sau họp đang mở`,
    followUpLoadedPill: (count, hasMore) =>
      hasMore ? `${count}+ việc sau họp đang mở` : `${count} việc sau họp đang mở`,
    followUpOfflinePill: (count) => `${count} việc sau họp (trên máy)`,
    openActionsTab: 'Mở việc sau họp',
    filterNeedsAction: 'Lọc việc cần làm',
    briefCue: (decisions, openItems, deals) => {
      const parts: string[] = [];
      if (decisions > 0) parts.push(`${decisions} quyết định`);
      if (openItems > 0) parts.push(`${openItems} việc mở`);
      if (deals > 0) parts.push(`${deals} cơ hội`);
      return parts.length > 0 ? parts.join(' · ') : null;
    },
    untitledMeeting: 'Cuộc họp chưa đặt tên',
  },
  en: {
    heading: 'Today & Follow-ups',
    remainingUnrecorded: (count) => `${count} meeting${count === 1 ? '' : 's'} left today`,
    statusLabels: {
      in_progress: 'In progress',
      starting_soon: 'Starting soon',
      today: 'Today',
    },
    recordNow: 'Record now',
    recordNowA11y: (title) => `Record meeting ${title} now`,
    openMeeting: 'Open meeting',
    openMeetingA11y: (title) => `Open meeting ${title}`,
    viewBrief: 'View brief',
    viewBriefA11y: (title) => `View pre-meeting brief for ${title}`,
    pendingUploadBadge: 'Pending upload',
    followUpPill: (count) => `${count} open follow-up${count === 1 ? '' : 's'}`,
    followUpLoadedPill: (count, hasMore) =>
      hasMore
        ? `${count}+ open follow-up${count === 1 ? '' : 's'}`
        : `${count} open follow-up${count === 1 ? '' : 's'}`,
    followUpOfflinePill: (count) => `${count} follow-up${count === 1 ? '' : 's'} (cached)`,
    openActionsTab: 'Open follow-ups',
    filterNeedsAction: 'Needs action',
    briefCue: (decisions, openItems, deals) => {
      const parts: string[] = [];
      if (decisions > 0) parts.push(`${decisions} decision${decisions === 1 ? '' : 's'}`);
      if (openItems > 0) parts.push(`${openItems} open item${openItems === 1 ? '' : 's'}`);
      if (deals > 0) parts.push(`${deals} deal${deals === 1 ? '' : 's'}`);
      return parts.length > 0 ? parts.join(' · ') : null;
    },
    untitledMeeting: 'Untitled meeting',
  },
};

export function getMobileDailyRitualCopy(locale: Locale): MobileDailyRitualCopy {
  return locale === 'en' ? MOBILE_DAILY_RITUAL_COPY.en : MOBILE_DAILY_RITUAL_COPY.vi;
}

function truncateSafe(value: string, max: number): string {
  if (value.length <= max) return value;
  let end = max <= 3 ? max : max - 3;
  while (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code < 0xd800 || code > 0xdbff) break;
    end -= 1;
  }
  return max <= 3 ? value.slice(0, end) : `${value.slice(0, end)}...`;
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

export function vietnamDayOfMs(ms: number): string {
  return new Date(ms + VN_OFFSET_MS).toISOString().slice(0, 10);
}

function normalizeIdKey(raw: unknown): string | null {
  const cleaned = sanitizeHermesDisplayLine(raw);
  return cleaned.length > 0 ? cleaned.toLowerCase() : null;
}

function normalizePendingSet(ids: ReadonlySet<string> | undefined): ReadonlySet<string> {
  const out = new Set<string>();
  if (!ids) return out;
  for (const id of ids) {
    const key = normalizeIdKey(id);
    if (key !== null) out.add(key);
  }
  return out;
}

interface CandidateItem {
  readonly event: UpcomingAgendaEvent;
  readonly briefDecisionsCount: number;
  readonly briefOpenItemsCount: number;
  readonly briefDealsCount: number;
}

const MAX_MEETING_DURATION_MS = 12 * 60 * 60 * 1000;

function isTodayOrInProgressEvent(
  event: UpcomingAgendaEvent,
  todayDay: string,
  nowMs: number,
): boolean {
  const startMs = parseIsoMs(event.startsAt);
  if (!Number.isFinite(startMs)) return false;
  if (vietnamDayOfMs(startMs) === todayDay) return true;
  const endMs = parseIsoMs(event.endsAt);
  return Number.isFinite(endMs) && startMs <= nowMs && endMs > nowMs;
}

function isMeetingLikeUpcomingEvent(event: UpcomingAgendaEvent): boolean {
  const hasSignal =
    (typeof event.joinUrl === 'string' && event.joinUrl.trim() !== '') ||
    (typeof event.invitees === 'number' && Number.isFinite(event.invitees) && event.invitees > 0);
  if (!hasSignal) return false;
  const startMs = parseIsoMs(event.startsAt);
  const endMs = parseIsoMs(event.endsAt);
  return (
    Number.isFinite(startMs) &&
    Number.isFinite(endMs) &&
    endMs > startMs &&
    endMs - startMs <= MAX_MEETING_DURATION_MS
  );
}

function collectTodayCandidates(
  today: MeetingsTodayFacts | null | undefined,
  upcomingEvents: readonly UpcomingAgendaEvent[] | null | undefined,
  todayDay: string,
  nowMs: number,
): readonly CandidateItem[] {
  if (today?.enabled === true && Array.isArray(today.items)) {
    if (today.items.length === 0) return [];
    const out: CandidateItem[] = [];
    for (const entry of today.items as readonly MeetingsTodayItem[]) {
      if (!entry || typeof entry !== 'object' || !entry.event || typeof entry.event !== 'object') {
        continue;
      }
      if (!isTodayOrInProgressEvent(entry.event, todayDay, nowMs)) {
        continue;
      }
      const brief = entry.brief;
      const briefDecisionsCount =
        brief && !brief.empty && Array.isArray(brief.decisions) ? brief.decisions.length : 0;
      const briefOpenItemsCount =
        brief && !brief.empty && Array.isArray(brief.items) ? brief.items.length : 0;
      const briefDealsCount =
        brief && !brief.empty && Array.isArray(brief.deals) ? brief.deals.length : 0;
      out.push({
        event: entry.event,
        briefDecisionsCount,
        briefOpenItemsCount,
        briefDealsCount,
      });
    }
    if (out.length > 0) return out;
  }

  if (Array.isArray(upcomingEvents) && upcomingEvents.length > 0) {
    const out: CandidateItem[] = [];
    for (const event of upcomingEvents) {
      if (!event || typeof event !== 'object') continue;
      if (!isTodayOrInProgressEvent(event, todayDay, nowMs)) continue;
      if (!isMeetingLikeUpcomingEvent(event)) continue;
      out.push({
        event,
        briefDecisionsCount: 0,
        briefOpenItemsCount: 0,
        briefDealsCount: 0,
      });
    }
    return out;
  }

  return [];
}

function resolveStatus(startMs: number, endMs: number, nowMs: number): {
  status: MobileDailyRitualStatus;
  isEnded: boolean;
} {
  if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
    if (nowMs >= startMs && nowMs < endMs) return { status: 'in_progress', isEnded: false };
    if (nowMs >= startMs - STARTING_SOON_WINDOW_MS && nowMs < startMs) {
      return { status: 'starting_soon', isEnded: false };
    }
    if (nowMs >= endMs) return { status: 'today', isEnded: true };
  }
  const isEnded = Number.isFinite(endMs) && endMs <= nowMs;
  return { status: 'today', isEnded };
}

function rankCandidate(status: MobileDailyRitualStatus, isRecorded: boolean): number {
  if (status === 'in_progress') return isRecorded ? 1 : 0;
  if (status === 'starting_soon') return isRecorded ? 3 : 2;
  return isRecorded ? 5 : 4;
}

const HIDDEN_MODEL: MobileDailyRitualModel = Object.freeze({
  visible: false,
  todayTotalCount: 0,
  todayRemainingUnrecordedCount: 0,
  nextMeeting: null,
  followUpCount: 0,
  followUpMeetingsCount: 0,
  followUpSource: 'offline-cache',
  hasMoreFollowUpPages: false,
  canOpenActionsTab: false,
});

/**
 * Summarizes already-loaded Today agenda, server/offline follow-up counts, and displayed items
 * into a compact daily meeting ritual model for Mobile MeetingsListScreen.
 */
export function buildMobileDailyRitual(
  input: BuildMobileDailyRitualInput,
): MobileDailyRitualModel {
  if (input.isBlocked) return HIDDEN_MODEL;
  if (sanitizeHermesDisplayLine(input.searchQuery ?? '') !== '') return HIDDEN_MODEL;

  const nowMs =
    typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  const todayDay = vietnamDayOfMs(nowMs);
  const pendingSet = normalizePendingSet(input.pendingAgendaIds);

  let todayTotalCount = 0;
  let todayRemainingUnrecordedCount = 0;
  let nextMeeting: MobileDailyRitualNextMeeting | null = null;

  if (!input.isOffline && input.role !== 'viewer') {
    const candidates = collectTodayCandidates(input.today, input.upcomingEvents, todayDay, nowMs);
    const seen = new Set<string>();
    const actionable: Array<{
      model: MobileDailyRitualNextMeeting;
      rank: number;
      startMs: number;
    }> = [];

    for (const candidate of candidates) {
      const idKey = normalizeIdKey(candidate.event.id);
      if (idKey === null || seen.has(idKey)) continue;
      seen.add(idKey);
      todayTotalCount += 1;

      const startMs = parseIsoMs(candidate.event.startsAt);
      const endMs = parseIsoMs(candidate.event.endsAt);
      const { status, isEnded } = resolveStatus(startMs, endMs, nowMs);
      const recordedMeetingId = sanitizeHermesDisplayLine(candidate.event.meetingId) || null;
      const isPendingUpload = pendingSet.has(idKey);

      if (isEnded) continue;
      if (recordedMeetingId === null && !isPendingUpload) {
        todayRemainingUnrecordedCount += 1;
      }

      const cleanTitle = truncateSafe(
        sanitizeHermesDisplayLine(candidate.event.title),
        MAX_DISPLAY_TITLE_LEN,
      );
      const canRecordNow =
        input.role !== 'viewer' &&
        !input.isOffline &&
        !input.isRecordingActive &&
        recordedMeetingId === null &&
        !isPendingUpload;
      const canOpenBrief = !input.isOffline && !input.isBlocked;

      actionable.push({
        model: {
          agendaId: sanitizeHermesDisplayLine(candidate.event.id),
          event: candidate.event,
          title: cleanTitle,
          startsAt: candidate.event.startsAt,
          endsAt: candidate.event.endsAt,
          status,
          recordedMeetingId,
          isPendingUpload,
          canRecordNow,
          canOpenBrief,
          briefDecisionsCount: candidate.briefDecisionsCount,
          briefOpenItemsCount: candidate.briefOpenItemsCount,
          briefDealsCount: candidate.briefDealsCount,
        },
        rank: rankCandidate(status, recordedMeetingId !== null || isPendingUpload),
        startMs: Number.isFinite(startMs) ? startMs : Number.POSITIVE_INFINITY,
      });
    }

    actionable.sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      if (a.startMs !== b.startMs) return a.startMs - b.startMs;
      return a.model.agendaId.localeCompare(b.model.agendaId);
    });
    nextMeeting = actionable[0]?.model ?? null;
  }

  let cachedFollowUpCount = 0;
  let followUpMeetingsCount = 0;
  if (Array.isArray(input.displayedItems)) {
    for (const item of input.displayedItems) {
      if (!item || typeof item !== 'object') continue;
      const count = clampNonNegativeInt(item.openActionCount);
      if (count !== null && count > 0) {
        cachedFollowUpCount += count;
        followUpMeetingsCount += 1;
      }
    }
  }

  const serverOpenTotal = clampNonNegativeInt(input.openActionsTotal);
  const useServerCount = !input.isOffline && serverOpenTotal !== null;
  const followUpCount = useServerCount ? serverOpenTotal : cachedFollowUpCount;
  const followUpSource: 'server' | 'loaded' | 'offline-cache' = input.isOffline
    ? 'offline-cache'
    : useServerCount
      ? 'server'
      : 'loaded';

  const hasMoreFollowUpPages = followUpSource === 'loaded' && input.hasMoreMeetings === true;

  const visible =
    todayRemainingUnrecordedCount > 0 || nextMeeting !== null || followUpCount > 0;

  return {
    visible,
    todayTotalCount,
    todayRemainingUnrecordedCount,
    nextMeeting,
    followUpCount,
    followUpMeetingsCount,
    followUpSource,
    hasMoreFollowUpPages,
    canOpenActionsTab: !input.isBlocked,
  };
}
