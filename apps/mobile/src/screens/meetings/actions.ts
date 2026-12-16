// SPDX-License-Identifier: AGPL-3.0-only
// Meetings list, detail/minutes loader, and explicit one-tap action-item accept executors with offline, viewer, and auth guards (issue #4889, Slice 3a).

import { isMfaRequired, isStepUpRequired, type LudyClient } from '@ludy/client';
import { readErrorCodeAndStatus, isAuthBlockingError } from '../approvals/model.ts';
import { isRateLimitedError, isValidUuid, type OrgRole } from '../conversations/model.ts';
import {
  ACTION_ITEM_TITLE_MAX,
  buildMeetingListInput,
  buildOpenActionsInput,
  buildTranscriptSearchInput,
  buildUpcomingPrepCards,
  canManageMeetingMinutesLinks,
  isLikelyNetworkError,
  isMeetingForbiddenError,
  isMeetingNotFoundError,
  isMeetingsModuleUnavailableError,
  MAX_BULK_ACCEPT_ITEMS,
  offeredPositionsForItem,
  sanitizeAgendaNext,
  sanitizeAgendaPrep,
  selectCleanActionItems,
  type ChartPosition,
  type MeetingActionItem,
  type MeetingActionItemAccepted,
  type MeetingDetail,
  type MeetingLinkTargetOption,
  type MeetingLinkTargets,
  type MeetingListItem,
  type MeetingResults,
  type MeetingSearchResult,
  type MeetingSeatOption,
  type MeetingTranscript,
  type MinutesLinkCreated,
  type MinutesLinkItems,
  type MinutesLinkRevoked,
  type MinutesLinkSwitch,
  type OpenActionItemDismissed,
  type OpenActionItemRow,
  type OpenActionItemsResult,
  type OpenActionOwnerScope,
  type UpcomingPrepCard,
} from './model.ts';

export type MeetingActionFailureReason =
  | 'offline'
  | 'viewer'
  | 'module-disabled'
  | 'not-found'
  | 'already-accepted'
  | 'already-dismissed'
  | 'no-clean-items'
  | 'minutes-link-off'
  | 'minutes-not-published'
  | 'minutes-link-limit'
  | 'minutes-link-not-found'
  | 'invalid-input'
  | 'stale'
  | 'rate-limited'
  | 'kernel-step-up'
  | 'auth'
  | 'refused';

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
