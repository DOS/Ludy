// SPDX-License-Identifier: AGPL-3.0-only
// Meetings list, detail/minutes loader, and explicit one-tap action-item accept executors with offline, viewer, and auth guards (issue #4889, Slice 3a).

import { isMfaRequired, isStepUpRequired, type LudyClient } from '@ludy/client';
import { readErrorCodeAndStatus, isAuthBlockingError } from '../approvals/model.ts';
import { isRateLimitedError, isValidUuid, type OrgRole } from '../conversations/model.ts';
import {
  ACTION_ITEM_TITLE_MAX,
  buildMeetingListInput,
  isLikelyNetworkError,
  isMeetingForbiddenError,
  isMeetingNotFoundError,
  isMeetingsModuleUnavailableError,
  MAX_BULK_ACCEPT_ITEMS,
  offeredPositionsForItem,
  selectCleanActionItems,
  type ChartPosition,
  type MeetingActionItem,
  type MeetingActionItemAccepted,
  type MeetingDetail,
  type MeetingLinkTargetOption,
  type MeetingLinkTargets,
  type MeetingListItem,
  type MeetingResults,
} from './model.ts';

export type MeetingActionFailureReason =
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
  if (code === 'NO_CLEAN_ITEMS') {
    return { ok: false, reason: 'no-clean-items', code };
  }
  // The item changed on the server since this phone loaded it (a redaction took a name out of its title, an edit): nothing was made, and the list is read again (#5941).
  if (code === 'DRAFT_STALE') {
    return { ok: false, reason: 'stale', code };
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

  let chartPositions: ChartPosition[] = [];
  const chartGet = (deps.client as { chart?: { get?: () => Promise<{ positions: ChartPosition[] }> } }).chart?.get;
  if (typeof chartGet === 'function') {
    try {
      const chart = await chartGet();
      chartPositions = Array.isArray(chart.positions) ? chart.positions : [];
    } catch {
      chartPositions = [];
    }
  }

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

/**
 * Accepts a single action item into a team task via `meetings.actionItems.accept`.
 * Requires explicit human confirmation (`confirmed === true`) and an unambiguous seat ID.
 */
export async function acceptMeetingActionItem(
  deps: MeetingActionDeps,
  input: AcceptActionItemInput,
): Promise<MeetingActionOutcome<MeetingActionItemAccepted>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.confirmed) return { ok: false, reason: 'invalid-input' };
  if (input.item.status === 'accepted') return { ok: false, reason: 'already-accepted' };
  if (!isValidUuid(input.item.id)) return { ok: false, reason: 'invalid-input' };

  const rawTitle = input.title ?? input.item.title;
  if (rawTitle.includes('\u0000')) return { ok: false, reason: 'invalid-input' };
  const title = rawTitle.trim();
  if (title.length === 0 || title.length > ACTION_ITEM_TITLE_MAX) {
    return { ok: false, reason: 'invalid-input' };
  }

  const offered = offeredPositionsForItem(input.item);
  const explicitSeat = input.positionId?.trim() ?? '';
  const resolvedSeat =
    explicitSeat.length > 0
      ? explicitSeat
      : offered.length === 1 && offered[0]
        ? offered[0].id
        : '';

  if (!isValidUuid(resolvedSeat)) {
    return { ok: false, reason: 'invalid-input' };
  }

  const due = input.due !== undefined ? input.due : input.item.whenDate;

  try {
    const accepted = await deps.client.meetings.actionItems.accept({
      itemId: input.item.id,
      confirmed: true,
      title,
      due: due ?? null,
      positionId: resolvedSeat,
      // The `updatedAt` of the item as this phone loaded it: the task is made only while the item is still that one, else DRAFT_STALE, so a title a redaction has since taken out never reaches a task (#5941).
      ...(input.item.updatedAt === undefined ? {} : { basedOn: input.item.updatedAt }),
    });
    return { ok: true, value: accepted };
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
