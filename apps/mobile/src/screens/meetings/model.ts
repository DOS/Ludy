// SPDX-License-Identifier: AGPL-3.0-only
// Pure data model, minutes formatting, action-item acceptance state, and safe error classification for mobile Meetings (issue #4889, Slice 3a).

import { isMfaRequired, isStepUpRequired, type LudyClient } from '@ludy/client';
import { formatDateShort, formatDateTimeShort, type Locale } from '../approvals/format.ts';
import {
  isAuthBlockingError,
  isLikelyNetworkError,
  readErrorCodeAndStatus,
} from '../approvals/model.ts';
import { isValidUuid, type OrgRole } from '../conversations/model.ts';

export type MeetingListItem = Awaited<ReturnType<LudyClient['meetings']['list']>>[number];
export type MeetingDetail = Awaited<ReturnType<LudyClient['meetings']['get']>>;
export type MeetingResults = Awaited<ReturnType<LudyClient['meetings']['results']['get']>>;
export type MeetingResultView = NonNullable<MeetingResults['published']>;
export type MeetingActionItem = MeetingResults['items'][number];
export type MeetingActionItemAccepted = Awaited<ReturnType<LudyClient['meetings']['actionItems']['accept']>>;
export type MeetingActionItemsAccepted = Awaited<ReturnType<LudyClient['meetings']['actionItems']['acceptClean']>>;
export type MeetingLinkTargets = Awaited<ReturnType<LudyClient['meetings']['linkTargets']>>;
export type MeetingLinkTargetOption = MeetingLinkTargets['projects'][number];
export type ChartResult = Awaited<ReturnType<LudyClient['chart']['get']>>;
export type ChartPosition = ChartResult['positions'][number];
export type MeetingVisibility = MeetingListItem['visibility'];
export type MeetingStatus = MeetingListItem['status'];
export type MeetingSeatOption = { id: string; title: string };

export const MEETINGS_PAGE_LIMIT = 20;
export const MEETING_SEARCH_MAX = 200;
export const ACTION_ITEM_TITLE_MAX = 300;
export const MAX_BULK_ACCEPT_ITEMS = 100;

export function normalizeMeetingSearchQuery(raw: string): string {
  return raw.replaceAll('\u0000', '').trim().slice(0, MEETING_SEARCH_MAX).trim();
}

export function buildMeetingListInput(options?: {
  search?: string;
  afterStartedAt?: string;
  afterId?: string;
  limit?: number;
}): Parameters<LudyClient['meetings']['list']>[0] {
  const search = options?.search ? normalizeMeetingSearchQuery(options.search) : '';
  const limit = Math.min(Math.max(1, Math.trunc(options?.limit ?? MEETINGS_PAGE_LIMIT)), 200);
  const hasCursor = Boolean(options?.afterStartedAt && options?.afterId);
  return {
    limit,
    ...(search.length > 0 ? { search } : {}),
    ...(hasCursor
      ? {
          afterStartedAt: options?.afterStartedAt,
          afterId: options?.afterId,
        }
      : {}),
  };
}

export function nextMeetingCursor(
  items: readonly MeetingListItem[],
): { afterStartedAt: string; afterId: string } | null {
  if (items.length === 0) return null;
  const last = items[items.length - 1];
  if (!last) return null;
  const afterStartedAt = last.startedAt ?? last.createdAt;
  if (!afterStartedAt || !isValidUuid(last.id)) return null;
  return { afterStartedAt, afterId: last.id };
}

export function mergeMeetingPages(pages: readonly (readonly MeetingListItem[])[]): MeetingListItem[] {
  const seen = new Set<string>();
  const merged: MeetingListItem[] = [];
  for (const page of pages) {
    for (const item of page) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      merged.push(item);
    }
  }
  return merged;
}

export function formatMeetingDateTime(
  meeting: Pick<MeetingListItem, 'startedAt' | 'createdAt'>,
  locale: Locale,
): string {
  return formatDateTimeShort(meeting.startedAt ?? meeting.createdAt, locale);
}

export function formatMeetingDuration(
  lengthSeconds: number | null | undefined,
  locale: Locale,
): string | null {
  if (typeof lengthSeconds !== 'number' || !Number.isFinite(lengthSeconds) || lengthSeconds <= 0) {
    return null;
  }
  const totalSeconds = Math.floor(lengthSeconds);
  if (totalSeconds < 60) {
    return locale === 'vi' ? `${totalSeconds} giây` : `${totalSeconds}s`;
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0) {
    if (locale === 'vi') return minutes > 0 ? `${hours} giờ ${minutes} phút` : `${hours} giờ`;
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  return locale === 'vi' ? `${totalMinutes} phút` : `${totalMinutes}m`;
}

export function formatTranscriptClock(seconds: number | null | undefined): string | null {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return null;
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  return hrs > 0 ? `${hrs}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function formatActionItemDue(
  item: Pick<MeetingActionItem, 'when' | 'whenDate'>,
  locale: Locale,
): string | null {
  if (item.whenDate) return formatDateShort(item.whenDate, locale);
  const raw = item.when.trim();
  return raw ? raw : null;
}

export function meetingVisibilityLabelKey(
  visibility: MeetingVisibility,
): 'meetings.visibility.attendees' | 'meetings.visibility.org' {
  return visibility === 'org' ? 'meetings.visibility.org' : 'meetings.visibility.attendees';
}

export function meetingStatusLabelKey(
  status: MeetingStatus,
): 'meetings.status.ready' | 'meetings.status.processing' | 'meetings.status.completed' | 'meetings.status.error' {
  if (status === 'completed') return 'meetings.status.completed';
  if (status === 'processing') return 'meetings.status.processing';
  if (status === 'error') return 'meetings.status.error';
  return 'meetings.status.ready';
}

export function buildMeetingsListWebPath(): string {
  return '/meetings';
}

export function buildMeetingWebPath(meetingId: string | null | undefined): string | null {
  if (!isValidUuid(meetingId)) return null;
  return `/meetings/${encodeURIComponent(meetingId)}`;
}

export function isMeetingsModuleUnavailableError(error: unknown): boolean {
  if (isAuthBlockingError(error) || isStepUpRequired(error) || isMfaRequired(error)) return false;
  const { code, status, message } = readErrorCodeAndStatus(error);
  if (code === 'MODULE_DISABLED' || code === 'MODULE_OFF' || code === 'APP_DISABLED') return true;
  if (status === 404 && /mô-đun|module|chưa được bật|chưa bật|disabled/i.test(message)) return true;
  return false;
}

export function isMeetingNotFoundError(error: unknown): boolean {
  if (isStepUpRequired(error) || isMfaRequired(error) || isAuthBlockingError(error)) return false;
  if (isMeetingsModuleUnavailableError(error)) return false;
  const { code, status } = readErrorCodeAndStatus(error);
  return code === 'MEETING_NOT_FOUND' || code === 'ACTION_ITEM_NOT_FOUND' || code === 'NOT_FOUND' || status === 404;
}

export function isMeetingForbiddenError(error: unknown): boolean {
  if (isStepUpRequired(error) || isMfaRequired(error) || isAuthBlockingError(error)) return false;
  const { code, status } = readErrorCodeAndStatus(error);
  return code === 'FORBIDDEN' || status === 403;
}

export interface MeetingMinutesView {
  hasPublished: boolean;
  publishedSummary: string;
  publishedDecisions: string[];
  publishedTainted: boolean;
  hasDraft: boolean;
  draftSummary: string;
  draftDecisions: string[];
  draftTainted: boolean;
  unpublishedNotice: boolean;
  aiOffNotice: boolean;
  publishedItems: MeetingActionItem[];
  draftItems: MeetingActionItem[];
}

function cleanDecisions(list: readonly string[] | null | undefined): string[] {
  if (!list) return [];
  return list.map((d) => d.trim()).filter(Boolean);
}

/**
 * Derives the display model for a meeting's minutes and action items.
 * Works fully with AI turned off, marks tainted AI content explicitly, and shows an unpublished notice when no published minutes exist yet.
 */
export function resolveMeetingMinutesView(
  results: MeetingResults | null | undefined,
  options: { aiEnabled: boolean },
): MeetingMinutesView {
  const publishedSummary = results?.published?.summary.trim() ?? '';
  const publishedDecisions = cleanDecisions(results?.published?.decisions);
  const hasPublished = Boolean(results?.published) && (publishedSummary.length > 0 || publishedDecisions.length > 0);
  const publishedTainted = Boolean(results?.published?.tainted);

  const canSeeDraft = Boolean(results?.isRecorder && results.draft);
  const draftSummary = canSeeDraft ? (results?.draft?.summary.trim() ?? '') : '';
  const draftDecisions = canSeeDraft ? cleanDecisions(results?.draft?.decisions) : [];
  const hasDraft = canSeeDraft && (draftSummary.length > 0 || draftDecisions.length > 0);
  const draftTainted = Boolean(canSeeDraft && results?.draft?.tainted);

  const items = results?.items ?? [];
  const publishedItems = items.filter((item) => item.stage === 'published');
  const draftItems = results?.isRecorder ? items.filter((item) => item.stage === 'draft') : [];

  return {
    hasPublished,
    publishedSummary,
    publishedDecisions,
    publishedTainted,
    hasDraft,
    draftSummary,
    draftDecisions,
    draftTainted,
    unpublishedNotice: !hasPublished,
    aiOffNotice: !options.aiEnabled,
    publishedItems,
    draftItems,
  };
}

/**
 * Resolves the pre-matched assignee positions for an action item without inventing or guessing seats.
 */
export function offeredPositionsForItem(item: Pick<MeetingActionItem, 'whoUserId' | 'positions' | 'suggestion'>): MeetingSeatOption[] {
  if (item.whoUserId === null) {
    return item.suggestion?.positions ? [...item.suggestion.positions] : [];
  }
  return [...item.positions];
}

export function activeChartSeats(positions: readonly ChartPosition[]): MeetingSeatOption[] {
  return positions
    .filter((pos) => pos.status !== 'archived')
    .map((pos) => ({ id: pos.id, title: pos.title }));
}

export interface ActionItemAcceptState {
  canAcceptRole: boolean;
  isAccepted: boolean;
  offeredSeats: MeetingSeatOption[];
  selectableSeats: MeetingSeatOption[];
  preselectedSeatId: string | null;
  requiresSeatChoice: boolean;
  needsTaintReview: boolean;
}

/**
 * Computes safe acceptance state for a single action item.
 * Pre-selects a seat ONLY when the matched person holds exactly one active seat; otherwise requires explicit human seat selection.
 */
export function resolveActionItemAcceptState(
  item: MeetingActionItem,
  options: { role: OrgRole; chartPositions?: readonly ChartPosition[] },
): ActionItemAcceptState {
  const canAcceptRole = options.role !== 'viewer';
  const isAccepted = item.status === 'accepted';
  const offeredSeats = offeredPositionsForItem(item);
  const preselectedSeatId = offeredSeats.length === 1 && offeredSeats[0] ? offeredSeats[0].id : null;
  const chartSeats = options.chartPositions ? activeChartSeats(options.chartPositions) : [];

  const ownIds = new Set(offeredSeats.map((s) => s.id));
  const selectableSeats: MeetingSeatOption[] =
    offeredSeats.length > 1
      ? offeredSeats
      : offeredSeats.length === 1
        ? offeredSeats
        : chartSeats;

  // Keep any offered seats first when combining with org chart seats.
  const mergedSeats =
    offeredSeats.length > 0 && chartSeats.length > 0 && offeredSeats.length !== 1
      ? [
          ...offeredSeats,
          ...chartSeats.filter((seat) => !ownIds.has(seat.id)),
        ]
      : selectableSeats;

  return {
    canAcceptRole,
    isAccepted,
    offeredSeats,
    selectableSeats: mergedSeats,
    preselectedSeatId,
    requiresSeatChoice: preselectedSeatId === null,
    needsTaintReview: item.tainted || item.flags.length > 0,
  };
}

const CONTACT_VALUE_RE = /(?:\S+@\S+\.\S+|\+?\d[\d\s().-]{6,}\d)/;

function cleanShareOwner(who: string): string | null {
  const trimmed = who.trim();
  if (!trimmed || CONTACT_VALUE_RE.test(trimmed)) return null;
  return trimmed;
}

/**
 * Formats ONLY published minutes (title, held time, published summary, published decisions, and published action items)
 * for 1-tap copy or native share. Never reads drafts, transcripts, audio metadata, or attendee lists/contacts.
 */
export function formatPublishedMinutesForShare(input: {
  title: string;
  heldAtLabel?: string | null;
  results: MeetingResults | null | undefined;
  locale: Locale;
}): string | null {
  const results = input.results;
  if (!results) return null;

  const summary = results.published?.summary.trim() ?? '';
  const decisions = cleanDecisions(results.published?.decisions);
  const publishedItems = results.items.filter((item) => item.stage === 'published' && item.title.trim().length > 0);

  if (summary.length === 0 && decisions.length === 0 && publishedItems.length === 0) {
    return null;
  }

  const sections: string[] = [];
  const cleanTitle = input.title.trim();
  const heldAt = input.heldAtLabel?.trim() ?? '';
  if (cleanTitle) {
    sections.push(heldAt ? `${cleanTitle}\n${heldAt}` : cleanTitle);
  } else if (heldAt) {
    sections.push(heldAt);
  }

  if (summary) {
    const label = input.locale === 'vi' ? 'Tóm tắt' : 'Summary';
    sections.push(`${label}:\n${summary}`);
  }

  if (decisions.length > 0) {
    const label = input.locale === 'vi' ? 'Quyết định' : 'Decisions';
    sections.push(`${label}:\n${decisions.map((decision) => `- ${decision}`).join('\n')}`);
  }

  if (publishedItems.length > 0) {
    const label = input.locale === 'vi' ? 'Việc cần làm' : 'Action items';
    const itemLines = publishedItems.map((item) => {
      const meta: string[] = [];
      const owner = cleanShareOwner(item.who);
      if (owner) meta.push(owner);
      const due = formatActionItemDue(item, input.locale);
      if (due) meta.push(due);
      const itemTitle = item.title.trim();
      return meta.length > 0 ? `- ${itemTitle} (${meta.join(', ')})` : `- ${itemTitle}`;
    });
    sections.push(`${label}:\n${itemLines.join('\n')}`);
  }

  return sections.join('\n\n');
}

export function selectCleanActionItems(items: readonly MeetingActionItem[]): MeetingActionItem[] {
  return items.filter((item) => item.status === 'suggested' && item.clean === true && isValidUuid(item.id));
}

/**
 * Maps unknown errors to safe localized user feedback without echoing raw server text, tokens, or PII.
 */
export function safeMeetingErrorKey(
  reason:
    | 'offline'
    | 'viewer'
    | 'module-disabled'
    | 'not-found'
    | 'already-accepted'
    | 'no-clean-items'
    | 'invalid-input'
    | 'stale'
    | 'rate-limited'
    | 'kernel-step-up'
    | 'auth'
    | 'refused',
):
  | 'meetings.detail.offlineReadOnly'
  | 'meetings.detail.viewerReadOnly'
  | 'meetings.moduleDisabled'
  | 'meetings.detail.error.notFound'
  | 'meetings.detail.alreadyAccepted'
  | 'meetings.detail.bulkAcceptNoneLeft'
  | 'meetings.detail.error.invalidInput'
  | 'meetings.detail.error.stale'
  | 'meetings.detail.error.rateLimited'
  | 'stepUp.kernel'
  | 'meetings.detail.error.forbidden'
  | 'meetings.detail.error.refused' {
  switch (reason) {
    case 'offline':
      return 'meetings.detail.offlineReadOnly';
    case 'viewer':
      return 'meetings.detail.viewerReadOnly';
    case 'module-disabled':
      return 'meetings.moduleDisabled';
    case 'not-found':
      return 'meetings.detail.error.notFound';
    case 'already-accepted':
      return 'meetings.detail.alreadyAccepted';
    case 'no-clean-items':
      return 'meetings.detail.bulkAcceptNoneLeft';
    case 'invalid-input':
      return 'meetings.detail.error.invalidInput';
    case 'stale':
      return 'meetings.detail.error.stale';
    case 'rate-limited':
      return 'meetings.detail.error.rateLimited';
    case 'kernel-step-up':
      return 'stepUp.kernel';
    case 'auth':
      return 'meetings.detail.error.forbidden';
    case 'refused':
      return 'meetings.detail.error.refused';
  }
}

export { isLikelyNetworkError };
