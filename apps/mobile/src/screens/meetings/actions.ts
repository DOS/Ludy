// SPDX-License-Identifier: AGPL-3.0-only
// Meetings list, detail/minutes loader, and explicit one-tap action-item accept executors with offline, viewer, and auth guards (issue #4889, Slice 3a).

import { isMfaRequired, isStepUpRequired, type LudyClient } from '@ludy/client';
import { readErrorCodeAndStatus, isAuthBlockingError } from '../approvals/model.ts';
import { isRateLimitedError, isValidUuid, type OrgRole } from '../conversations/model.ts';
import {
  ACTION_ITEM_TITLE_MAX,
  buildActionItemCreatePayload,
  buildActionItemEditPayload,
  buildMeetingListInput,
  buildOpenActionsInput,
  buildSaveSummaryPayload,
  buildSetTemplatePayload,
  buildTranscriptSearchInput,
  buildUpcomingPrepCards,
  canEditActionItem,
  canManageMeetingMinutesLinks,
  cleanSpeakerDisplayName,
  filterActiveOrgTemplates,
  isLikelyNetworkError,
  isMeetingForbiddenError,
  isMeetingNotFoundError,
  isMeetingsModuleUnavailableError,
  isRecorderUserId,
  MAX_BULK_ACCEPT_ITEMS,
  offeredPositionsForItem,
  resolveMeetingVisibilityMode,
  sanitizeAgendaNext,
  sanitizeAgendaPrep,
  sanitizeUpcomingAgendaList,
  selectCleanActionItems,
  validateMeetingAskQuestion,
  validateMeetingRenameTitle,
  validateSpeakerRenameInput,
  type ActionItemCreated,
  type ActionItemDeleted,
  type ActionItemEditBaseline,
  type ActionItemEditDraft,
  type ActionItemEdited,
  type ChartPosition,
  type MeetingActionItem,
  type MeetingActionItemAccepted,
  type MeetingAskAnswer,
  type MeetingAskLines,
  type MeetingAskStatus,
  type MeetingDeleted,
  type MeetingDetail,
  type MeetingDraftReviewed,
  type MeetingFailureReasonKey,
  type MeetingLink,
  type MeetingLinkTargetOption,
  type MeetingLinkTargets,
  type MeetingListItem,
  type MeetingReaderResult,
  type MeetingRenamed,
  type MeetingResultPublished,
  type MeetingResults,
  type MeetingResultSaved,
  type MeetingSearchResult,
  type MeetingSeatOption,
  type MeetingSpeakerNamed,
  type MeetingSpeakerSuggestions,
  type MeetingSummarized,
  type MeetingSummaryCopied,
  type MeetingSummaryStatus,
  type MeetingSummaryTemplate,
  type MeetingTemplateSetDone,
  type MeetingTranscript,
  type MinutesLinkCreated,
  type MinutesLinkItems,
  type MinutesLinkRevoked,
  type MinutesLinkSwitch,
  type MinutesTemplateCopy,
  type MinutesTemplateView,
  type OpenActionItemDismissed,
  type OpenActionItemRow,
  type OpenActionItemsResult,
  type OpenActionOwnerScope,
  type OrgMemberSummary,
  type UpcomingAgendaEvent,
  type UpcomingPrepCard,
} from './model.ts';

export type MeetingActionFailureReason = MeetingFailureReasonKey;

export type MeetingActionOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      reason: MeetingActionFailureReason;
      code?: string | null;
      retryAfterSeconds?: number | null;
    };

export interface MeetingActionDeps {
  client: LudyClient;
  isOffline?: boolean;
  onKernelError?: (error: unknown) => void;
}

function mapMeetingError<T>(
  error: unknown,
  onKernelError?: (error: unknown) => void,
): MeetingActionOutcome<T> {
  if (isStepUpRequired(error) || isMfaRequired(error)) {
    onKernelError?.(error);
    return { ok: false, reason: 'kernel-step-up' };
  }
  if (isAuthBlockingError(error)) {
    onKernelError?.(error);
    return { ok: false, reason: 'auth' };
  }
  if (isMeetingsModuleUnavailableError(error)) {
    const { code } = readErrorCodeAndStatus(error);
    return { ok: false, reason: 'module-disabled', code };
  }
  const { code } = readErrorCodeAndStatus(error);
  if (code === 'ACTION_ITEM_ACCEPTED') {
    return { ok: false, reason: 'already-accepted', code };
  }
  if (code === 'ACTION_ITEM_DISMISSED') {
    return { ok: false, reason: 'already-dismissed', code };
  }
  if (code === 'NO_CLEAN_ITEMS') {
    return { ok: false, reason: 'no-clean-items', code };
  }
  // The item changed on the server since this phone loaded it (a redaction took a name out of its title, an edit, or unpublished): nothing was made, and the list is read again (#5941).
  if (code === 'DRAFT_STALE' || code === 'ACTION_ITEM_NOT_PUBLISHED') {
    return { ok: false, reason: 'stale', code };
  }
  if (code === 'MINUTES_LINK_OFF') {
    return { ok: false, reason: 'minutes-link-off', code };
  }
  if (code === 'MINUTES_NOT_PUBLISHED') {
    return { ok: false, reason: 'minutes-not-published', code };
  }
  if (code === 'MINUTES_LINK_LIMIT') {
    return { ok: false, reason: 'minutes-link-limit', code };
  }
  if (code === 'MINUTES_LINK_NOT_FOUND') {
    return { ok: false, reason: 'minutes-link-not-found', code };
  }
  if (code === 'VY_NOT_ALLOWED') {
    return { ok: false, reason: 'vy-not-allowed', code };
  }
  if (code === 'AI_BUDGET_EXHAUSTED' || code === 'BUDGET_EXHAUSTED') {
    return { ok: false, reason: 'ai-budget', code };
  }
  if (code === 'AI_STOPPED' || code === 'KILL_SWITCH_ON' || code === 'KILL_SWITCH') {
    return { ok: false, reason: 'ai-stopped', code };
  }
  if (code === 'SUMMARY_OFF') {
    return { ok: false, reason: 'summary-off', code };
  }
  if (code === 'ASK_OFF') {
    return { ok: false, reason: 'ask-off', code };
  }
  if (code === 'ASK_BUSY') {
    const rate = isRateLimitedError(error);
    return {
      ok: false,
      reason: 'ask-busy',
      code,
      retryAfterSeconds: rate.retryAfterSeconds,
    };
  }
  if (code === 'SPEAKER_LABEL_GONE') {
    return { ok: false, reason: 'speaker-label-gone', code };
  }
  if (code === 'SPEAKER_NAME_INVALID') {
    return { ok: false, reason: 'speaker-name-invalid', code };
  }
  if (code === 'SPEAKER_NAME_TAKEN') {
    return { ok: false, reason: 'speaker-name-taken', code };
  }
  if (code === 'SPEAKER_NAME_UNCHANGED') {
    return { ok: false, reason: 'speaker-name-unchanged', code };
  }
  if (code === 'TRANSCRIPT_CORRECTION_HAS_PERSONAL_DATA') {
    return { ok: false, reason: 'speaker-personal-data', code };
  }
  if (code === 'TRANSCRIPT_REDACTION_MARK_FORGED') {
    return { ok: false, reason: 'speaker-redaction-forged', code };
  }
  if (code === 'SUMMARY_BUSY' || code === 'VY_RUN_BUSY') {
    const rate = isRateLimitedError(error);
    return {
      ok: false,
      reason: 'summary-busy',
      code,
      retryAfterSeconds: rate.retryAfterSeconds,
    };
  }
  if (code === 'TRANSCRIBE_RUNNING') {
    return { ok: false, reason: 'transcribe-running', code };
  }
  if (code === 'TRANSCRIPT_EMPTY') {
    return { ok: false, reason: 'transcript-empty', code };
  }
  if (code === 'DRAFT_SUMMARY_EXISTS') {
    return { ok: false, reason: 'draft-exists', code };
  }
  if (code === 'SUMMARY_ALREADY_COPIED') {
    return { ok: false, reason: 'already-copied', code };
  }
  if (code === 'SUMMARY_SOURCE_CHANGED') {
    return { ok: false, reason: 'summary-source-changed', code };
  }
  if (code === 'SUMMARY_TEMPLATE_CHANGED') {
    return { ok: false, reason: 'summary-template-changed', code };
  }
  if (
    code === 'SUMMARY_RESULT_NOT_FOUND' ||
    code === 'SUMMARY_RESULT_NOT_READY' ||
    code === 'SUMMARY_RESULT_INVALID' ||
    code === 'VY_RUN_NOT_LIVE'
  ) {
    return { ok: false, reason: 'summary-result-unavailable', code };
  }
  if (code === 'DRAFT_NOT_REVIEWED') {
    return { ok: false, reason: 'draft-not-reviewed', code };
  }
  if (code === 'STALE_TRANSCRIPT_REVIEW') {
    return { ok: false, reason: 'stale-transcript-review', code };
  }
  if (code === 'NOTHING_TO_PUBLISH') {
    return { ok: false, reason: 'nothing-to-publish', code };
  }
  if (code === 'CHAPTER_ANCHOR_LOST') {
    return { ok: false, reason: 'chapter-anchor-lost', code };
  }
  if (code === 'TEMPLATE_MISMATCH') {
    return { ok: false, reason: 'template-mismatch', code };
  }
  if (code === 'MINUTES_TEMPLATE_NOT_FOUND') {
    return { ok: false, reason: 'minutes-template-not-found', code };
  }
  if (code === 'MINUTES_TEMPLATE_ARCHIVED') {
    return { ok: false, reason: 'minutes-template-archived', code };
  }
  if (code === 'MINUTES_PUBLISHED' || code === 'TEMPLATE_LOCKED') {
    return { ok: false, reason: 'template-locked', code };
  }
  if (code === 'SUMMARY_REQUIRED') {
    return { ok: false, reason: 'invalid-input', code };
  }
  if (code === 'TOO_MANY_ITEMS') {
    return { ok: false, reason: 'too-many-items', code };
  }
  if (code === 'INVALID_READER') {
    return { ok: false, reason: 'invalid-reader', code };
  }
  if (code === 'MEETING_TITLE_EMPTY') {
    return { ok: false, reason: 'meeting-title-empty', code };
  }
  if (code === 'MEETING_TITLE_TOO_LONG') {
    return { ok: false, reason: 'meeting-title-too-long', code };
  }
  if (isMeetingNotFoundError(error)) {
    return { ok: false, reason: 'not-found', code };
  }
  if (isMeetingForbiddenError(error)) {
    return { ok: false, reason: 'auth', code };
  }
  const rate = isRateLimitedError(error);
  if (rate.rateLimited) {
    return {
      ok: false,
      reason: 'rate-limited',
      code: 'RATE_LIMITED',
      retryAfterSeconds: rate.retryAfterSeconds,
    };
  }
  if (isLikelyNetworkError(error)) {
    return { ok: false, reason: 'offline' };
  }
  return { ok: false, reason: 'refused', code };
}

export async function listMeetings(
  deps: MeetingActionDeps,
  input?: {
    search?: string;
    afterStartedAt?: string;
    afterId?: string;
    limit?: number;
  },
): Promise<MeetingActionOutcome<MeetingListItem[]>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const items = await deps.client.meetings.list(buildMeetingListInput(input));
    return { ok: true, value: items };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

async function readChartPositions(client: LudyClient): Promise<ChartPosition[]> {
  const chartHolder = client as { chart?: { get?: () => Promise<{ positions: ChartPosition[] }> } };
  if (typeof chartHolder.chart?.get !== 'function') return [];
  try {
    const chart = await chartHolder.chart.get();
    return Array.isArray(chart.positions) ? chart.positions : [];
  } catch {
    return [];
  }
}

export interface LoadedMeetingDetail {
  meeting: MeetingDetail;
  results: MeetingResults | null;
  resultsRestricted: boolean;
  chartPositions: ChartPosition[];
}

export async function loadMeetingDetail(
  deps: MeetingActionDeps,
  input: { meetingId: string },
): Promise<MeetingActionOutcome<LoadedMeetingDetail>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };

  let meeting: MeetingDetail;
  try {
    meeting = await deps.client.meetings.get({ meetingId: input.meetingId });
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }

  let results: MeetingResults | null = null;
  let resultsRestricted = false;
  try {
    results = await deps.client.meetings.results.get({ meetingId: input.meetingId });
  } catch (error) {
    if (isMeetingForbiddenError(error)) {
      resultsRestricted = true;
    } else {
      return mapMeetingError(error, deps.onKernelError);
    }
  }

  const chartPositions = await readChartPositions(deps.client);

  return {
    ok: true,
    value: {
      meeting,
      results,
      resultsRestricted,
      chartPositions,
    },
  };
}

export interface AcceptActionItemInput {
  item: MeetingActionItem;
  role: OrgRole;
  confirmed: boolean;
  positionId?: string | null;
  title?: string;
  due?: string | null;
}

export interface AcceptOpenActionItemInput {
  row: OpenActionItemRow;
  role: OrgRole;
  confirmed: boolean;
  positionId?: string | null;
  title?: string;
  due?: string | null;
}

async function executeActionItemAccept(
  deps: MeetingActionDeps,
  params: {
    itemId: string;
    isAccepted: boolean;
    offeredSeats: readonly MeetingSeatOption[];
    rawTitle: string;
    due: string | null;
    updatedAt?: string;
    role: OrgRole;
    confirmed: boolean;
    positionId?: string | null;
  },
): Promise<MeetingActionOutcome<MeetingActionItemAccepted>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (params.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!params.confirmed) return { ok: false, reason: 'invalid-input' };
  if (params.isAccepted) return { ok: false, reason: 'already-accepted' };
  if (!isValidUuid(params.itemId)) return { ok: false, reason: 'invalid-input' };

  if (params.rawTitle.includes('\u0000')) return { ok: false, reason: 'invalid-input' };
  const title = params.rawTitle.trim();
  if (title.length === 0 || title.length > ACTION_ITEM_TITLE_MAX) {
    return { ok: false, reason: 'invalid-input' };
  }

  const explicitSeat = params.positionId?.trim() ?? '';
  const resolvedSeat =
    explicitSeat.length > 0
      ? explicitSeat
      : params.offeredSeats.length === 1 && params.offeredSeats[0]
        ? params.offeredSeats[0].id
        : '';

  if (!isValidUuid(resolvedSeat)) {
    return { ok: false, reason: 'invalid-input' };
  }

  try {
    const accepted = await deps.client.meetings.actionItems.accept({
      itemId: params.itemId,
      confirmed: true,
      title,
      due: params.due ?? null,
      positionId: resolvedSeat,
      // The `updatedAt` of the item as this phone loaded it: the task is made only while the item is still that one, else DRAFT_STALE, so a title a redaction has since taken out never reaches a task (#5941).
      ...(params.updatedAt === undefined ? {} : { basedOn: params.updatedAt }),
    });
    return { ok: true, value: accepted };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Accepts a single action item into a team task via `meetings.actionItems.accept`.
 * Requires explicit human confirmation (`confirmed === true`) and an unambiguous seat ID.
 */
export async function acceptMeetingActionItem(
  deps: MeetingActionDeps,
  input: AcceptActionItemInput,
): Promise<MeetingActionOutcome<MeetingActionItemAccepted>> {
  return executeActionItemAccept(deps, {
    itemId: input.item.id,
    isAccepted: input.item.status === 'accepted',
    offeredSeats: offeredPositionsForItem(input.item),
    rawTitle: input.title ?? input.item.title,
    due: input.due !== undefined ? input.due : input.item.whenDate,
    updatedAt: input.item.updatedAt,
    role: input.role,
    confirmed: input.confirmed,
    positionId: input.positionId,
  });
}

/**
 * Accepts a single unassigned row from Open Actions into a team task via `meetings.actionItems.accept`.
 * Requires explicit human confirmation (`confirmed === true`) and an unambiguous seat ID.
 */
export async function acceptOpenActionItem(
  deps: MeetingActionDeps,
  input: AcceptOpenActionItemInput,
): Promise<MeetingActionOutcome<MeetingActionItemAccepted>> {
  return executeActionItemAccept(deps, {
    itemId: input.row.id,
    isAccepted: input.row.assigned,
    offeredSeats: input.row.positions ? [...input.row.positions] : [],
    rawTitle: input.title ?? input.row.title,
    due: input.due !== undefined ? input.due : input.row.whenDate,
    updatedAt: input.row.updatedAt,
    role: input.role,
    confirmed: input.confirmed,
    positionId: input.positionId,
  });
}

export interface LoadedAgendaPrep {
  enabled: boolean;
  cards: UpcomingPrepCard[];
}

/**
 * Loads Pre-Meeting Prep cards for upcoming series meetings within 30 minutes via `meetings.agenda.prep`,
 * optionally paired with `meetings.agenda.next` for upcoming title, time, and call platform.
 * Works with AI turned off; skips RPC for viewers or offline mode.
 */
export async function loadAgendaPrep(
  deps: MeetingActionDeps,
  input: { role: OrgRole },
): Promise<MeetingActionOutcome<LoadedAgendaPrep>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };

  const agenda = deps.client.meetings?.agenda;
  if (typeof agenda?.prep !== 'function') {
    return { ok: true, value: { enabled: false, cards: [] } };
  }

  let rawPrep: unknown;
  try {
    rawPrep = await deps.client.meetings.agenda.prep({});
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }

  const prep = sanitizeAgendaPrep(rawPrep);
  if (!prep) {
    return { ok: false, reason: 'refused' };
  }

  if (!prep.enabled || prep.items.length === 0) {
    return { ok: true, value: { enabled: prep.enabled, cards: [] } };
  }

  let nextResult = null;
  if (typeof agenda.next === 'function') {
    try {
      const rawNext = await deps.client.meetings.agenda.next({});
      nextResult = sanitizeAgendaNext(rawNext);
    } catch (error) {
      if (isAuthBlockingError(error) || isStepUpRequired(error) || isMfaRequired(error)) {
        deps.onKernelError?.(error);
      }
      nextResult = null;
    }
  }

  return {
    ok: true,
    value: {
      enabled: true,
      cards: buildUpcomingPrepCards(prep, nextResult),
    },
  };
}

export interface LoadedUpcomingAgenda {
  enabled: boolean;
  events: UpcomingAgendaEvent[];
  more: boolean;
}

/**
 * Loads upcoming calendar meetings (next 7 days) via `meetings.agenda.list({ range: 'upcoming' })`.
 * Deterministic, works with AI off, and avoids triggering tenant revocation on viewer 403 refusals.
 */
export async function loadUpcomingAgenda(
  deps: MeetingActionDeps,
  input?: { role?: OrgRole },
): Promise<MeetingActionOutcome<LoadedUpcomingAgenda>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };

  const agenda = deps.client.meetings?.agenda;
  if (typeof agenda?.list !== 'function') {
    return { ok: true, value: { enabled: false, events: [], more: false } };
  }

  let raw: unknown;
  try {
    raw = await agenda.list({ range: 'upcoming' });
  } catch (error) {
    if (
      input?.role === 'viewer' &&
      !isMeetingsModuleUnavailableError(error) &&
      isMeetingForbiddenError(error)
    ) {
      const { code } = readErrorCodeAndStatus(error);
      return { ok: false, reason: 'viewer', code };
    }
    return mapMeetingError(error, deps.onKernelError);
  }

  const parsed = sanitizeUpcomingAgendaList(raw);
  if (!parsed) {
    return { ok: false, reason: 'refused' };
  }

  return {
    ok: true,
    value: parsed,
  };
}

export interface LoadedOpenActionItems {
  result: OpenActionItemsResult;
  chartPositions: ChartPosition[];
}

/**
 * Loads cross-meeting open action items via `meetings.actionItems.openList`, optionally loading
 * org chart seats on initial fetch so unassigned rows can be assigned in 1 tap.
 */
export async function loadOpenActionItems(
  deps: MeetingActionDeps,
  input: {
    role: OrgRole;
    ownerScope?: OpenActionOwnerScope;
    limit?: number;
    offset?: number;
    includeChart?: boolean;
  },
): Promise<MeetingActionOutcome<LoadedOpenActionItems>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };

  const ownerScope = input.ownerScope === 'mine' ? 'mine' : 'all';
  const requestInput = buildOpenActionsInput({
    ownerScope,
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
    ...(input.offset !== undefined ? { offset: input.offset } : {}),
  });

  let result: OpenActionItemsResult;
  try {
    result = await deps.client.meetings.actionItems.openList(requestInput);
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }

  const chartPositions = input.includeChart ? await readChartPositions(deps.client) : [];
  return {
    ok: true,
    value: {
      result,
      chartPositions,
    },
  };
}

export interface DismissActionItemInput {
  row: Pick<OpenActionItemRow, 'id' | 'assigned' | 'isRecorder'>;
  role: OrgRole;
  confirmed: boolean;
}

/**
 * Non-destructively dismisses an unassigned published action item from Open actions (recorder-only).
 * Preserves published minutes and any existing tasks on the server.
 */
export async function dismissMeetingActionItem(
  deps: MeetingActionDeps,
  input: DismissActionItemInput,
): Promise<MeetingActionOutcome<OpenActionItemDismissed>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.row.isRecorder) return { ok: false, reason: 'auth' };
  if (!input.confirmed) return { ok: false, reason: 'invalid-input' };
  if (input.row.assigned) return { ok: false, reason: 'already-accepted' };
  if (!isValidUuid(input.row.id)) return { ok: false, reason: 'invalid-input' };

  try {
    const dismissed = await deps.client.meetings.actionItems.dismiss({
      itemId: input.row.id,
      confirmed: true,
    });
    return { ok: true, value: dismissed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

const EMPTY_LINK_TARGETS: MeetingLinkTargets = { projects: [], parties: [] };

function sanitizeLinkTargetOptions(raw: unknown): MeetingLinkTargetOption[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: MeetingLinkTargetOption[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as { id?: unknown; name?: unknown };
    if (typeof obj.id !== 'string' || !isValidUuid(obj.id)) continue;
    const id = obj.id.toLowerCase();
    if (seen.has(id)) continue;
    const name = typeof obj.name === 'string' ? obj.name.trim().slice(0, 200) : '';
    if (!name) continue;
    seen.add(id);
    out.push({ id, name });
    if (out.length >= 20) break;
  }
  return out;
}

/**
 * Fetches optional pre-tagging Project and Customer choices via `meetings.linkTargets`.
 * Degrades silently to empty lists when offline, forbidden, or unavailable on older servers.
 */
export async function loadMeetingLinkTargets(deps: MeetingActionDeps): Promise<MeetingLinkTargets> {
  if (deps.isOffline) return EMPTY_LINK_TARGETS;
  const fn = (deps.client as { meetings?: { linkTargets?: (input: Record<string, never>) => Promise<unknown> } }).meetings
    ?.linkTargets;
  if (typeof fn !== 'function') return EMPTY_LINK_TARGETS;
  try {
    const raw = (await fn({})) as { projects?: unknown; parties?: unknown } | null;
    return {
      projects: sanitizeLinkTargetOptions(raw?.projects),
      parties: sanitizeLinkTargetOptions(raw?.parties),
    };
  } catch (error) {
    if (isAuthBlockingError(error) || isStepUpRequired(error) || isMfaRequired(error)) {
      deps.onKernelError?.(error);
    }
    return EMPTY_LINK_TARGETS;
  }
}

export interface BulkAcceptItemFailure {
  itemId: string;
  title: string;
  reason: MeetingActionFailureReason;
}

export interface BulkAcceptCleanResult {
  accepted: number;
  taskIds: string[];
  skippedCount: number;
  failed: BulkAcceptItemFailure[];
  usedFallback: boolean;
}

export interface BulkAcceptCleanInput {
  meetingId: string;
  items: readonly MeetingActionItem[];
  role: OrgRole;
  confirmed: boolean;
}

const FATAL_BULK_REASONS: ReadonlySet<MeetingActionFailureReason> = new Set([
  'offline',
  'viewer',
  'module-disabled',
  'rate-limited',
  'kernel-step-up',
  'auth',
]);

/**
 * Bulk-accepts clean action items after explicit confirmation.
 * Uses `meetings.actionItems.acceptClean` when permitted/available on the server, falling back to bounded sequential
 * `meetings.actionItems.accept` calls with per-item failure tracking if `acceptClean` is absent.
 */
export async function acceptCleanMeetingActionItems(
  deps: MeetingActionDeps,
  input: BulkAcceptCleanInput,
): Promise<MeetingActionOutcome<BulkAcceptCleanResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.confirmed) return { ok: false, reason: 'invalid-input' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };

  const cleanItems = selectCleanActionItems(input.items).slice(0, MAX_BULK_ACCEPT_ITEMS);
  if (cleanItems.length === 0) {
    return { ok: false, reason: 'no-clean-items', code: 'NO_CLEAN_ITEMS' };
  }

  const acceptCleanFn = (
    deps.client.meetings.actionItems as {
      acceptClean?: (args: { meetingId: string; confirmed: true }) => Promise<{
        meetingId: string;
        accepted: number;
        taskIds: string[];
      }>;
    }
  ).acceptClean;

  if (typeof acceptCleanFn === 'function') {
    try {
      const res = await acceptCleanFn({ meetingId: input.meetingId, confirmed: true });
      const taskIds = Array.isArray(res.taskIds) ? res.taskIds : [];
      const accepted = typeof res.accepted === 'number' && Number.isFinite(res.accepted) ? res.accepted : taskIds.length;
      const skippedCount = Math.max(0, cleanItems.length - accepted);
      return {
        ok: true,
        value: {
          accepted,
          taskIds,
          skippedCount,
          failed: [],
          usedFallback: false,
        },
      };
    } catch (error) {
      const { code, message } = readErrorCodeAndStatus(error);
      const commandAbsent =
        code === 'COMMAND_NOT_FOUND' ||
        (code === 'NOT_FOUND' && !isMeetingsModuleUnavailableError(error) && !/meeting/i.test(message));
      if (!commandAbsent) {
        return mapMeetingError(error, deps.onKernelError);
      }
    }
  }

  const taskIds: string[] = [];
  const failed: BulkAcceptItemFailure[] = [];

  for (const item of cleanItems) {
    const outcome = await acceptMeetingActionItem(deps, {
      item,
      role: input.role,
      confirmed: true,
    });
    if (outcome.ok) {
      taskIds.push(outcome.value.taskId);
      continue;
    }
    const isMeetingGone = outcome.reason === 'not-found' && outcome.code !== 'ACTION_ITEM_NOT_FOUND';
    if (FATAL_BULK_REASONS.has(outcome.reason) || isMeetingGone) {
      if (taskIds.length === 0 && failed.length === 0) {
        return outcome;
      }
      failed.push({ itemId: item.id, title: item.title, reason: outcome.reason });
      break;
    }
    failed.push({ itemId: item.id, title: item.title, reason: outcome.reason });
  }

  return {
    ok: true,
    value: {
      accepted: taskIds.length,
      taskIds,
      skippedCount: 0,
      failed,
      usedFallback: true,
    },
  };
}

/**
 * Searches across readable meeting transcript lines via `meetings.search` (no AI call, works with AI off).
 */
export async function searchMeetingTranscripts(
  deps: MeetingActionDeps,
  input: {
    q: string;
    role: OrgRole;
    limit?: number;
    offset?: number;
  },
): Promise<MeetingActionOutcome<MeetingSearchResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };

  const requestInput = buildTranscriptSearchInput({
    q: input.q,
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
    ...(input.offset !== undefined ? { offset: input.offset } : {}),
  });
  if (!requestInput) return { ok: false, reason: 'invalid-input' };

  try {
    const result = await deps.client.meetings.search(requestInput);
    return { ok: true, value: result };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Loads the caller's readable transcript segments for a meeting via `meetings.transcript.get`.
 */
export async function loadMeetingTranscript(
  deps: MeetingActionDeps,
  input: { meetingId: string; role: OrgRole },
): Promise<MeetingActionOutcome<MeetingTranscript>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };

  try {
    const transcript = await deps.client.meetings.transcript.get({ meetingId: input.meetingId });
    return { ok: true, value: transcript };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Loads the org-wide public minutes-link switch and this meeting's existing links via
 * `meetings.minutesLink.switch.get` and `meetings.minutesLink.list`.
 */
export async function loadMeetingMinutesLinks(
  deps: MeetingActionDeps,
  input: { meetingId: string; isRecorder: boolean; role: OrgRole },
): Promise<MeetingActionOutcome<MinutesLinkItems>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!canManageMeetingMinutesLinks({ isRecorder: input.isRecorder, role: input.role })) {
    return { ok: false, reason: 'auth' };
  }
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };

  const switchGetFn = (
    deps.client.meetings.minutesLink as {
      switch?: { get?: (arg: Record<string, never>) => Promise<MinutesLinkSwitch> };
    }
  ).switch?.get;

  try {
    const [switchState, listResult] = await Promise.all([
      typeof switchGetFn === 'function' ? switchGetFn({}) : Promise.resolve(null),
      deps.client.meetings.minutesLink.list({ meetingId: input.meetingId }),
    ]);
    return {
      ok: true,
      value: {
        // Fail closed when switch.get is unavailable so external link creation is never advertised unconfirmed.
        enabled: Boolean(switchState?.enabled) && listResult.enabled,
        items: Array.isArray(listResult.items) ? listResult.items : [],
      },
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Creates a one-time shareable read-only published minutes link (recorder-only).
 */
export async function createMeetingMinutesLink(
  deps: MeetingActionDeps,
  input: { meetingId: string; isRecorder: boolean; role: OrgRole },
): Promise<MeetingActionOutcome<MinutesLinkCreated>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };

  try {
    const created = await deps.client.meetings.minutesLink.create({ meetingId: input.meetingId });
    return { ok: true, value: created };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Revokes an active published minutes link after explicit human confirmation.
 */
export async function revokeMeetingMinutesLink(
  deps: MeetingActionDeps,
  input: { meetingId: string; linkId: string; isRecorder: boolean; role: OrgRole; confirmed: boolean },
): Promise<MeetingActionOutcome<MinutesLinkRevoked>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!canManageMeetingMinutesLinks({ isRecorder: input.isRecorder, role: input.role })) {
    return { ok: false, reason: 'auth' };
  }
  if (!input.confirmed) return { ok: false, reason: 'invalid-input' };
  if (!isValidUuid(input.meetingId) || !isValidUuid(input.linkId)) {
    return { ok: false, reason: 'invalid-input' };
  }

  try {
    const revoked = await deps.client.meetings.minutesLink.revoke({
      meetingId: input.meetingId,
      linkId: input.linkId,
    });
    return { ok: true, value: revoked };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

export interface SaveMeetingDraftSummaryInput {
  meetingId: string;
  isRecorder: boolean;
  role: OrgRole;
  template: MeetingSummaryTemplate;
  copy?: MinutesTemplateCopy | null;
  summaryText: string;
  sectionValues: Readonly<Record<string, string>>;
  decisions: readonly string[];
  basedOn?: string | null;
}

/**
 * Saves the recorder's inline-edited draft summary (or template sections) and decisions via
 * `meetings.results.saveSummary`, carrying the `basedOn` optimistic concurrency lock.
 */
export async function saveMeetingDraftSummary(
  deps: MeetingActionDeps,
  input: SaveMeetingDraftSummaryInput,
): Promise<MeetingActionOutcome<MeetingResultSaved>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };

  const built = buildSaveSummaryPayload({
    meetingId: input.meetingId,
    template: input.template,
    copy: input.copy ?? null,
    summaryText: input.summaryText,
    sectionValues: input.sectionValues,
    decisions: input.decisions,
    basedOn: input.basedOn,
  });
  if (!built.ok) {
    return { ok: false, reason: 'invalid-input' };
  }

  try {
    const saved = await deps.client.meetings.results.saveSummary(built.payload);
    return { ok: true, value: saved };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Reads Vy summary availability for the meeting recorder (`meetings.results.summaryStatus`).
 * Fails closed to `enabled: false, reason: 'off'` when AI is disabled on the deployment.
 */
export async function loadMeetingSummaryStatus(
  deps: MeetingActionDeps,
  input: { meetingId: string; isRecorder: boolean; role: OrgRole; aiEnabled: boolean },
): Promise<MeetingActionOutcome<MeetingSummaryStatus>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };
  if (!input.aiEnabled) {
    return { ok: true, value: { meetingId: input.meetingId, enabled: false, reason: 'off' } };
  }

  try {
    const status = await deps.client.meetings.results.summaryStatus({ meetingId: input.meetingId });
    return { ok: true, value: status };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Triggers the recorder's Vy summary run (`meetings.results.summarize`).
 * Works only for the recorder when AI is enabled; manual draft editing never depends on this.
 */
export async function summarizeMeetingWithVy(
  deps: MeetingActionDeps,
  input: { meetingId: string; isRecorder: boolean; role: OrgRole; aiEnabled: boolean },
): Promise<MeetingActionOutcome<MeetingSummarized>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!input.aiEnabled) return { ok: false, reason: 'summary-off' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };

  try {
    const summarized = await deps.client.meetings.results.summarize({ meetingId: input.meetingId });
    return { ok: true, value: summarized };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Copies a finished Vy summary run into the recorder's private tainted draft (`meetings.results.copySummary`).
 */
export async function copyMeetingVySummaryToDraft(
  deps: MeetingActionDeps,
  input: { meetingId: string; runId: string; isRecorder: boolean; role: OrgRole; aiEnabled: boolean },
): Promise<MeetingActionOutcome<MeetingSummaryCopied>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!input.aiEnabled) return { ok: false, reason: 'summary-off' };
  if (!isValidUuid(input.meetingId) || !isValidUuid(input.runId)) {
    return { ok: false, reason: 'invalid-input' };
  }

  try {
    const copied = await deps.client.meetings.results.copySummary({
      meetingId: input.meetingId,
      runId: input.runId,
    });
    return { ok: true, value: copied };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Marks AI-tainted draft rows and/or unread machine transcript lines as reviewed by the recorder (`meetings.results.review`).
 */
export async function reviewMeetingDraft(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    isRecorder: boolean;
    role: OrgRole;
    confirmed: boolean;
    ids: readonly string[];
    transcriptKey?: string;
  },
): Promise<MeetingActionOutcome<MeetingDraftReviewed>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!input.confirmed || !isValidUuid(input.meetingId)) {
    return { ok: false, reason: 'invalid-input' };
  }

  const ids = [...new Set(input.ids.filter((id) => isValidUuid(id)))];
  const transcript = input.transcriptKey?.trim();
  if (ids.length === 0 && !transcript) {
    return { ok: false, reason: 'invalid-input' };
  }

  try {
    const reviewed = await deps.client.meetings.results.review({
      meetingId: input.meetingId,
      confirmed: true,
      ids,
      ...(transcript ? { transcript } : {}),
    });
    return { ok: true, value: reviewed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Publishes the recorder's draft minutes, action items, and draft transcript to meeting readers (`meetings.results.publish`).
 * Always requires explicit human confirmation (`confirmed === true`).
 */
export async function publishMeetingMinutes(
  deps: MeetingActionDeps,
  input: { meetingId: string; isRecorder: boolean; role: OrgRole; confirmed: boolean },
): Promise<MeetingActionOutcome<MeetingResultPublished>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!input.confirmed || !isValidUuid(input.meetingId)) {
    return { ok: false, reason: 'invalid-input' };
  }

  try {
    const published = await deps.client.meetings.results.publish({
      meetingId: input.meetingId,
      confirmed: true,
    });
    return { ok: true, value: published };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Checks whether the current member can ask Vy across readable meeting transcripts (`meetings.ask.status`).
 * Fails closed to `enabled: false, reason: 'off'` when AI is disabled on the deployment.
 */
export async function loadMeetingAskStatus(
  deps: MeetingActionDeps,
  input: { role: OrgRole; aiEnabled: boolean },
): Promise<MeetingActionOutcome<MeetingAskStatus>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.aiEnabled) {
    return { ok: true, value: { enabled: false, reason: 'off', estimate: null } };
  }

  try {
    const status = await deps.client.meetings.ask.status({});
    return { ok: true, value: status };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Asks Vy a grounded question scoped strictly to one meeting's readable transcript (`meetings.ask.ask`).
 * Nothing is stored or shared; citations point back to transcript segments the member can already read.
 */
export async function askVyOverMeetingTranscript(
  deps: MeetingActionDeps,
  input: { meetingId: string; question: string; role: OrgRole; aiEnabled: boolean },
): Promise<MeetingActionOutcome<MeetingAskAnswer>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.aiEnabled) return { ok: false, reason: 'ask-off' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };

  const validated = validateMeetingAskQuestion(input.question);
  if (!validated.ok) return { ok: false, reason: 'invalid-input' };

  try {
    const answer = await deps.client.meetings.ask.ask({
      meetingId: input.meetingId,
      question: validated.question,
    });
    return { ok: true, value: answer };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Deterministic keyword fallback over one meeting's readable transcript (`meetings.ask.lines`)
 * when AI is off, paused, forbidden, or out of budget. Uses zero AI calls.
 */
export async function searchMeetingAskLines(
  deps: MeetingActionDeps,
  input: { meetingId: string; question: string; role: OrgRole },
): Promise<MeetingActionOutcome<MeetingAskLines>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };

  const validated = validateMeetingAskQuestion(input.question);
  if (!validated.ok) return { ok: false, reason: 'invalid-input' };

  try {
    const result = await deps.client.meetings.ask.lines({
      meetingId: input.meetingId,
      question: validated.question,
    });
    return { ok: true, value: result };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Loads recorder-only speaker-name suggestions produced by a finished Vy summary run (`meetings.results.speakerSuggestions`).
 */
export async function loadMeetingSpeakerSuggestions(
  deps: MeetingActionDeps,
  input: { meetingId: string; runId: string; isRecorder: boolean; role: OrgRole },
): Promise<MeetingActionOutcome<MeetingSpeakerSuggestions>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!isValidUuid(input.meetingId) || !isValidUuid(input.runId)) {
    return { ok: false, reason: 'invalid-input' };
  }

  try {
    const result = await deps.client.meetings.results.speakerSuggestions({
      meetingId: input.meetingId,
      runId: input.runId,
    });
    return { ok: true, value: result };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

export interface DeterministicSpeakerQuickPicks {
  attendeeNames: string[];
  contactNames: string[];
}

/**
 * Loads deterministic attendee display names and linked CRM contact labels for 1-tap speaker naming
 * when AI is off or no Vy summary run is present. Never reads emails or fails on optional endpoints.
 */
export async function loadDeterministicSpeakerQuickPicks(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    isRecorder: boolean;
    role: OrgRole;
    recorderUserId?: string | null;
    readers?: readonly string[];
  },
): Promise<DeterministicSpeakerQuickPicks> {
  if (deps.isOffline || input.role === 'viewer' || !input.isRecorder || !isValidUuid(input.meetingId)) {
    return { attendeeNames: [], contactNames: [] };
  }

  const orgGetFn = (deps.client as { org?: { get?: () => Promise<{ members?: OrgMemberSummary[] }> } }).org?.get;
  const linksListFn = (
    deps.client as {
      meetings?: { links?: { list?: (args: { meetingId: string }) => Promise<MeetingLink[]> } };
    }
  ).meetings?.links?.list;

  const [orgRes, linksRes] = await Promise.allSettled([
    typeof orgGetFn === 'function' ? orgGetFn() : Promise.resolve(null),
    typeof linksListFn === 'function' ? linksListFn({ meetingId: input.meetingId }) : Promise.resolve(null),
  ]);

  if (orgRes.status === 'rejected') {
    const err = orgRes.reason;
    if (isAuthBlockingError(err) || isStepUpRequired(err) || isMfaRequired(err)) {
      deps.onKernelError?.(err);
    }
  }
  if (linksRes.status === 'rejected') {
    const err = linksRes.reason;
    if (isAuthBlockingError(err) || isStepUpRequired(err) || isMfaRequired(err)) {
      deps.onKernelError?.(err);
    }
  }

  const attendeeNames: string[] = [];
  if (orgRes.status === 'fulfilled' && orgRes.value && Array.isArray(orgRes.value.members)) {
    const namesById = new Map<string, string>();
    for (const member of orgRes.value.members) {
      const cleaned = cleanSpeakerDisplayName(member.displayName);
      if (cleaned && typeof member.userId === 'string') {
        namesById.set(member.userId.toLowerCase(), cleaned);
      }
    }
    const orderedIds = [
      ...(input.recorderUserId ? [input.recorderUserId] : []),
      ...(input.readers ?? []),
    ];
    const seenIds = new Set<string>();
    const seenNames = new Set<string>();
    for (const id of orderedIds) {
      const normalizedId = id.toLowerCase();
      if (seenIds.has(normalizedId)) continue;
      seenIds.add(normalizedId);
      const name = namesById.get(normalizedId);
      if (name && !seenNames.has(name)) {
        seenNames.add(name);
        attendeeNames.push(name);
      }
    }
  }

  const contactNames: string[] = [];
  if (linksRes.status === 'fulfilled' && Array.isArray(linksRes.value)) {
    const seenContacts = new Set<string>();
    for (const link of linksRes.value) {
      if (link.kind !== 'party') continue;
      const cleaned = cleanSpeakerDisplayName(link.label);
      if (cleaned && !seenContacts.has(cleaned)) {
        seenContacts.add(cleaned);
        contactNames.push(cleaned);
      }
    }
  }

  return { attendeeNames, contactNames };
}

/**
 * Batch-renames a speaker label across all draft lines of one meeting (`meetings.results.nameSpeaker`).
 * Works 100% deterministically with AI off; published lines are untouched.
 */
export async function renameMeetingSpeaker(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    oldLabel: string;
    newName: string;
    role: OrgRole;
    isRecorder: boolean;
    confirmMerge?: boolean;
  },
): Promise<MeetingActionOutcome<MeetingSpeakerNamed>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };

  const validated = validateSpeakerRenameInput({
    oldLabel: input.oldLabel,
    rawName: input.newName,
  });
  if (!validated.ok) {
    return {
      ok: false,
      reason: validated.reason === 'unchanged' ? 'speaker-name-unchanged' : 'invalid-input',
    };
  }

  try {
    const named = await deps.client.meetings.results.nameSpeaker({
      meetingId: input.meetingId,
      label: input.oldLabel,
      name: validated.newName,
      ...(input.confirmMerge ? { confirmMerge: true } : {}),
    });
    return { ok: true, value: named };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Loads org member display labels for attendee linking in draft action-item forms.
 * Degrades cleanly to `[]` if unavailable without exposing auth/step-up errors.
 */
export async function loadMeetingOrgMembers(
  deps: MeetingActionDeps,
  input: { role: OrgRole; isRecorder: boolean; includeNonRecorder?: boolean },
): Promise<OrgMemberSummary[]> {
  if (deps.isOffline || input.role === 'viewer' || (!input.isRecorder && !input.includeNonRecorder)) {
    return [];
  }
  const orgGetFn = (deps.client as { org?: { get?: () => Promise<{ members?: OrgMemberSummary[] }> } }).org?.get;
  if (typeof orgGetFn !== 'function') {
    return [];
  }
  try {
    const res = await orgGetFn();
    return Array.isArray(res?.members) ? res.members : [];
  } catch (error) {
    if (isAuthBlockingError(error) || isStepUpRequired(error) || isMfaRequired(error)) {
      deps.onKernelError?.(error);
    }
    return [];
  }
}

export interface CreateMeetingActionItemInput {
  meetingId: string;
  isRecorder: boolean;
  role: OrgRole;
  title: string;
  who?: string;
  whoUserId?: string | null;
  when?: string;
  whenDate?: string | null;
}

/**
 * Creates a manual draft action item via `meetings.actionItems.create`.
 * Works deterministically with AI off; recorder and non-viewer only.
 */
export async function createMeetingActionItem(
  deps: MeetingActionDeps,
  input: CreateMeetingActionItemInput,
): Promise<MeetingActionOutcome<ActionItemCreated>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };

  const built = buildActionItemCreatePayload({
    meetingId: input.meetingId,
    title: input.title,
    who: input.who ?? '',
    whoUserId: input.whoUserId ?? null,
    when: input.when ?? '',
    whenDate: input.whenDate ?? '',
  });
  if (!built.ok) {
    return { ok: false, reason: 'invalid-input' };
  }

  try {
    const created = await deps.client.meetings.actionItems.create(built.payload);
    return { ok: true, value: created };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

export interface EditMeetingActionItemInput {
  item: Pick<
    MeetingActionItem,
    'id' | 'stage' | 'status' | 'title' | 'who' | 'whoUserId' | 'when' | 'whenDate' | 'updatedAt'
  >;
  isRecorder: boolean;
  role: OrgRole;
  draft: ActionItemEditDraft;
  baseline?: ActionItemEditBaseline;
}

/**
 * Edits a draft action item via `meetings.actionItems.edit` carrying the `basedOn` optimistic lock.
 * Omits unchanged `whoUserId` so removed attendees do not block editing other fields.
 */
export async function editMeetingActionItem(
  deps: MeetingActionDeps,
  input: EditMeetingActionItemInput,
): Promise<MeetingActionOutcome<ActionItemEdited & { unchanged?: boolean }>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (input.item.status === 'accepted') return { ok: false, reason: 'already-accepted' };
  if (input.item.status === 'dismissed') return { ok: false, reason: 'already-dismissed' };
  if (!canEditActionItem({ isRecorder: input.isRecorder, role: input.role, stage: input.item.stage, status: input.item.status })) {
    return { ok: false, reason: 'item-locked' };
  }

  const baseline: ActionItemEditBaseline = input.baseline ?? {
    title: input.item.title,
    who: input.item.who,
    whoUserId: input.item.whoUserId,
    when: input.item.when,
    whenDate: input.item.whenDate,
    basedOn: input.item.updatedAt,
  };

  const built = buildActionItemEditPayload({
    itemId: input.item.id,
    baseline,
    draft: input.draft,
  });
  if (!built.ok) {
    return { ok: false, reason: 'invalid-input' };
  }
  if (!built.payload) {
    return { ok: true, value: { itemId: input.item.id, unchanged: true } };
  }

  try {
    const edited = await deps.client.meetings.actionItems.edit(built.payload);
    return { ok: true, value: edited };
  } catch (error) {
    const mapped = mapMeetingError<ActionItemEdited & { unchanged?: boolean }>(error, deps.onKernelError);
    if (!mapped.ok && mapped.reason === 'refused') {
      const { code, status } = readErrorCodeAndStatus(error);
      if (
        code === 'STALE' ||
        code === 'STALE_REVISION' ||
        code === 'CONFLICT' ||
        (!code && status === 409)
      ) {
        return { ok: false, reason: 'stale', code };
      }
    }
    return mapped;
  }
}

export interface DeleteMeetingActionItemInput {
  item: Pick<MeetingActionItem, 'id' | 'stage' | 'status'>;
  isRecorder: boolean;
  role: OrgRole;
  confirmed: boolean;
}

/**
 * Deletes an unaccepted draft action item via `meetings.actionItems.delete` after explicit human confirmation.
 */
export async function deleteMeetingActionItem(
  deps: MeetingActionDeps,
  input: DeleteMeetingActionItemInput,
): Promise<MeetingActionOutcome<ActionItemDeleted>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!input.confirmed || !isValidUuid(input.item.id)) return { ok: false, reason: 'invalid-input' };
  if (input.item.status === 'accepted') return { ok: false, reason: 'already-accepted' };
  if (input.item.status === 'dismissed') return { ok: false, reason: 'already-dismissed' };
  if (input.item.stage !== 'draft') return { ok: false, reason: 'item-locked' };

  try {
    const deleted = await deps.client.meetings.actionItems.delete({ itemId: input.item.id });
    return { ok: true, value: deleted };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Manually renames a meeting title via `meetings.rename` (trimmed, cleaned, length-bounded to 1..200).
 * Works 100% deterministically with AI off and without transcript.
 */
export async function renameMeetingTitle(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    title: string;
    isRecorder: boolean;
    role: OrgRole;
  },
): Promise<MeetingActionOutcome<MeetingRenamed>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };

  const validated = validateMeetingRenameTitle(input.title);
  if (!validated.ok) {
    return {
      ok: false,
      reason: validated.reason === 'empty' ? 'meeting-title-empty' : 'meeting-title-too-long',
    };
  }

  try {
    const renamed = await deps.client.meetings.rename({
      meetingId: input.meetingId,
      title: validated.title,
    });
    return { ok: true, value: renamed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Loads active (non-archived) custom minutes templates for the current org (`meetings.template.list`).
 * Recorder and non-viewer only; works deterministically with AI off.
 */
export async function loadMeetingOrgTemplates(
  deps: MeetingActionDeps,
  input: { isRecorder: boolean; role: OrgRole },
): Promise<MeetingActionOutcome<MinutesTemplateView[]>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };

  try {
    const res = await deps.client.meetings.template.list({});
    return { ok: true, value: filterActiveOrgTemplates(res.templates) };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Switches a meeting's minutes template post-recording (`meetings.setTemplate`).
 * Passes `templateId` if and only if `summaryTemplate === 'custom'`.
 * Works deterministically with AI off; recorder and non-viewer only.
 */
export async function setMeetingSummaryTemplate(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    summaryTemplate: MeetingSummaryTemplate;
    templateId?: string | null;
    isRecorder: boolean;
    role: OrgRole;
  },
): Promise<MeetingActionOutcome<MeetingTemplateSetDone>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };

  const built = buildSetTemplatePayload({
    meetingId: input.meetingId,
    summaryTemplate: input.summaryTemplate,
    templateId: input.templateId,
  });
  if (!built.ok) {
    return { ok: false, reason: 'invalid-input' };
  }

  try {
    const updated = await deps.client.meetings.setTemplate(built.payload);
    return { ok: true, value: updated };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Grants an eligible active non-viewer org member read access to an `'attendees'` meeting (`meetings.readers.add`).
 * Recorder and non-viewer only; works deterministically with AI off.
 */
export async function addMeetingReader(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    userId: string;
    visibility: string | null | undefined;
    recorderUserId?: string | null;
    existingReaders?: readonly string[];
    isRecorder: boolean;
    role: OrgRole;
  },
): Promise<MeetingActionOutcome<MeetingReaderResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (resolveMeetingVisibilityMode(input.visibility) !== 'attendees') {
    return { ok: false, reason: 'not-attendees-visibility' };
  }
  if (!isValidUuid(input.meetingId) || !isValidUuid(input.userId)) {
    return { ok: false, reason: 'invalid-input' };
  }
  if (
    isRecorderUserId(input.userId, input.recorderUserId) ||
    input.existingReaders?.some((id) => id.toLowerCase() === input.userId.toLowerCase())
  ) {
    return { ok: false, reason: 'reader-already-added' };
  }

  try {
    const added = await deps.client.meetings.readers.add({
      meetingId: input.meetingId,
      userId: input.userId,
    });
    return { ok: true, value: added };
  } catch (error) {
    const mapped = mapMeetingError<MeetingReaderResult>(error, deps.onKernelError);
    if (!mapped.ok && mapped.reason === 'invalid-reader') {
      return { ok: false, reason: 'reader-ineligible', code: mapped.code };
    }
    return mapped;
  }
}

/**
 * Removes a non-recorder reader from an `'attendees'` meeting (`meetings.readers.remove`) after explicit human confirmation.
 * Never allows removing the meeting recorder.
 */
export async function removeMeetingReader(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    userId: string;
    visibility: string | null | undefined;
    recorderUserId: string | null | undefined;
    isRecorder: boolean;
    role: OrgRole;
    confirmed: boolean;
  },
): Promise<MeetingActionOutcome<MeetingReaderResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (resolveMeetingVisibilityMode(input.visibility) !== 'attendees') {
    return { ok: false, reason: 'not-attendees-visibility' };
  }
  if (!input.confirmed || !isValidUuid(input.meetingId) || !isValidUuid(input.userId)) {
    return { ok: false, reason: 'invalid-input' };
  }
  if (isRecorderUserId(input.userId, input.recorderUserId)) {
    return { ok: false, reason: 'cannot-remove-recorder' };
  }

  try {
    const removed = await deps.client.meetings.readers.remove({
      meetingId: input.meetingId,
      userId: input.userId,
    });
    return { ok: true, value: removed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Permanently deletes a meeting recorded by the current user (`meetings.delete`) after explicit human confirmation.
 * Never calls `ownerDelete`; recorder and non-viewer only.
 */
export async function deleteMeeting(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    isRecorder: boolean;
    role: OrgRole;
    confirmed: boolean;
  },
): Promise<MeetingActionOutcome<MeetingDeleted>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!input.confirmed || !isValidUuid(input.meetingId)) {
    return { ok: false, reason: 'invalid-input' };
  }

  try {
    const deleted = await deps.client.meetings.delete({
      meetingId: input.meetingId,
    });
    return { ok: true, value: deleted };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}
