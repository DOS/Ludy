// SPDX-License-Identifier: AGPL-3.0-only
// Safe Complete / Reopen action helper for Mobile Post-Meeting Action Checklist
// (Initiative 4J-3, issue #12888). Fails closed offline, for viewers, for unaccepted rows,
// and for hidden tasks. Resolves taskId from optional row.taskId or falls back to
// loadMeetingDetail (meetings.results.get) so this slice is merge-order independent from 4J-2.

import { isMfaRequired, isStepUpRequired, type LudyClient } from '@ludy/client';
import { createIdempotencyKey, type RandomBytesPort } from '../approvals/format.ts';
import { isAuthBlockingError } from '../approvals/model.ts';
import { isRateLimitedError, isValidUuid, type OrgRole } from '../conversations/model.ts';
import * as meetingActions from './actions.ts';
import {
  isLikelyNetworkError,
  isMeetingForbiddenError,
  isMeetingNotFoundError,
  isMeetingsModuleUnavailableError,
  type OpenActionItemRow,
} from './model.ts';
import { extractRowTaskId, type MobileActionTaskToggleStatus } from './today-checklist-model.ts';

export type ToggleMobileActionTaskStatusFailureReason =
  | 'offline'
  | 'viewer'
  | 'unassigned'
  | 'task-hidden'
  | 'task-not-found'
  | 'invalid-input'
  | 'auth'
  | 'module-disabled'
  | 'rate-limited'
  | 'kernel-step-up'
  | 'refused';

export type ToggleMobileActionTaskStatusOutcome =
  | { ok: true; taskId: string; status: MobileActionTaskToggleStatus }
  | {
      ok: false;
      reason: ToggleMobileActionTaskStatusFailureReason;
      retryAfterSeconds?: number | null;
    };

export interface ToggleMobileActionTaskStatusInput {
  client: Pick<LudyClient, 'meetings' | 'tasks'>;
  isOffline: boolean;
  role: OrgRole;
  row: OpenActionItemRow & { taskId?: string | null };
  nextStatus: MobileActionTaskToggleStatus;
  idempotencyKey?: string;
  crypto?: RandomBytesPort;
  isStillValid?: () => boolean;
  onKernelError?: (error: unknown) => void;
  loadMeetingDetailFn?: typeof meetingActions.loadMeetingDetail;
}

let fallbackIdempotencySeq = 0;

function generateChecklistIdempotencyKey(cryptoPort?: RandomBytesPort): string {
  if (cryptoPort) {
    return createIdempotencyKey(cryptoPort);
  }
  const globalCrypto = (globalThis as {
    crypto?: {
      randomUUID?: () => string;
      getRandomValues?: (arr: Uint8Array) => Uint8Array;
    };
  }).crypto;
  if (typeof globalCrypto?.randomUUID === 'function') {
    const id = globalCrypto.randomUUID();
    if (isValidUuid(id)) return id;
  }
  if (typeof globalCrypto?.getRandomValues === 'function') {
    return createIdempotencyKey({
      randomBytes: (len) => globalCrypto.getRandomValues!(new Uint8Array(len)),
    });
  }
  return createIdempotencyKey({
    randomBytes: (len) => {
      const out = new Uint8Array(len);
      const now = Date.now();
      fallbackIdempotencySeq = (fallbackIdempotencySeq + 1) >>> 0;
      const seq = fallbackIdempotencySeq;
      for (let i = 0; i < len; i += 1) {
        const randByte = Math.floor(Math.random() * 256);
        const timeByte = Math.floor(now / 256 ** (i % 6)) & 0xff;
        const seqByte = (seq >>> ((i % 4) * 8)) & 0xff;
        out[i] = (randByte ^ timeByte ^ seqByte) & 0xff;
      }
      return out;
    },
  });
}

function mapDetailFailureReason(
  reason: meetingActions.MeetingActionFailureReason,
  retryAfterSeconds?: number | null,
): ToggleMobileActionTaskStatusOutcome {
  if (reason === 'offline') return { ok: false, reason: 'offline' };
  if (reason === 'auth') return { ok: false, reason: 'auth' };
  if (reason === 'module-disabled') return { ok: false, reason: 'module-disabled' };
  if (reason === 'rate-limited') {
    return { ok: false, reason: 'rate-limited', retryAfterSeconds: retryAfterSeconds ?? null };
  }
  if (reason === 'kernel-step-up') return { ok: false, reason: 'kernel-step-up' };
  if (reason === 'not-found') return { ok: false, reason: 'task-not-found' };
  return { ok: false, reason: 'refused' };
}

function mapTaskMutationError(
  error: unknown,
  onKernelError?: (error: unknown) => void,
): ToggleMobileActionTaskStatusOutcome {
  if (isStepUpRequired(error) || isMfaRequired(error)) {
    onKernelError?.(error);
    return { ok: false, reason: 'kernel-step-up' };
  }
  if (isAuthBlockingError(error)) {
    onKernelError?.(error);
    return { ok: false, reason: 'auth' };
  }
  if (isMeetingsModuleUnavailableError(error)) {
    return { ok: false, reason: 'module-disabled' };
  }
  const rate = isRateLimitedError(error);
  if (rate.rateLimited) {
    return { ok: false, reason: 'rate-limited', retryAfterSeconds: rate.retryAfterSeconds };
  }
  if (isMeetingForbiddenError(error)) {
    return { ok: false, reason: 'task-hidden' };
  }
  if (isMeetingNotFoundError(error)) {
    return { ok: false, reason: 'task-not-found' };
  }
  if (isLikelyNetworkError(error)) {
    return { ok: false, reason: 'offline' };
  }
  return { ok: false, reason: 'refused' };
}

/**
 * Toggles an accepted meeting action item's linked task between `done` and `todo`
 * via `tasks.setStatus`. Fails closed offline, for viewers, for unaccepted rows,
 * and for hidden tasks. Falls back to `loadMeetingDetail` (`meetings.results.get`)
 * when `row.taskId` is not present on the `openList` row.
 */
export async function toggleMobileActionTaskStatus(
  input: ToggleMobileActionTaskStatusInput,
): Promise<ToggleMobileActionTaskStatusOutcome> {
  if (input.isOffline) {
    return { ok: false, reason: 'offline' };
  }
  if (input.role === 'viewer') {
    return { ok: false, reason: 'viewer' };
  }
  if (!input.row || typeof input.row !== 'object') {
    return { ok: false, reason: 'invalid-input' };
  }
  if (input.row.assigned !== true) {
    return { ok: false, reason: 'unassigned' };
  }
  if (input.row.taskHidden === true) {
    return { ok: false, reason: 'task-hidden' };
  }
  if (input.nextStatus !== 'done' && input.nextStatus !== 'todo') {
    return { ok: false, reason: 'invalid-input' };
  }
  if (!isValidUuid(input.row.id) || !isValidUuid(input.row.meetingId)) {
    return { ok: false, reason: 'invalid-input' };
  }
  if (input.isStillValid && !input.isStillValid()) {
    return { ok: false, reason: 'auth' };
  }

  let taskId = extractRowTaskId(input.row);

  if (!taskId) {
    const defaultDetailLoader =
      Object.prototype.hasOwnProperty.call(meetingActions, 'loadMeetingDetail') &&
      typeof meetingActions.loadMeetingDetail === 'function'
        ? meetingActions.loadMeetingDetail
        : null;
    const detailLoader = input.loadMeetingDetailFn ?? defaultDetailLoader;

    if (detailLoader) {
      const detailOutcome = await detailLoader(
        {
          client: input.client as LudyClient,
          isOffline: input.isOffline,
          ...(input.onKernelError ? { onKernelError: input.onKernelError } : {}),
        },
        { meetingId: input.row.meetingId },
      );

      if (!detailOutcome.ok) {
        return mapDetailFailureReason(detailOutcome.reason, detailOutcome.retryAfterSeconds);
      }
      if (detailOutcome.value.resultsRestricted || !detailOutcome.value.results) {
        return { ok: false, reason: 'task-hidden' };
      }
      const targetIdLower = input.row.id.trim().toLowerCase();
      const matched = detailOutcome.value.results.items.find(
        (item) => typeof item.id === 'string' && item.id.trim().toLowerCase() === targetIdLower,
      );
      if (matched && typeof matched.taskId === 'string' && isValidUuid(matched.taskId.trim())) {
        taskId = matched.taskId.trim();
      } else {
        return { ok: false, reason: 'task-not-found' };
      }
    } else {
      try {
        const results = await input.client.meetings.results.get({
          meetingId: input.row.meetingId,
        });
        const targetIdLower = input.row.id.trim().toLowerCase();
        const matched = results?.items?.find(
          (item) => typeof item.id === 'string' && item.id.trim().toLowerCase() === targetIdLower,
        );
        if (matched && typeof matched.taskId === 'string' && isValidUuid(matched.taskId.trim())) {
          taskId = matched.taskId.trim();
        } else {
          return { ok: false, reason: 'task-not-found' };
        }
      } catch (error) {
        return mapTaskMutationError(error, input.onKernelError);
      }
    }
  }

  // Re-verify caller session/tenant/epoch binding right before mutating so a mid-flight account
  // or org switch during detail lookup never executes tasks.setStatus under the new session.
  if (input.isStillValid && !input.isStillValid()) {
    return { ok: false, reason: 'auth' };
  }

  const idempotencyKey =
    typeof input.idempotencyKey === 'string' && isValidUuid(input.idempotencyKey.trim())
      ? input.idempotencyKey.trim()
      : generateChecklistIdempotencyKey(input.crypto);

  try {
    // Bind procedure reference before invoking to keep static source invariants intact.
    const updateTaskStatus = input.client.tasks.setStatus;
    await updateTaskStatus({
      id: taskId,
      status: input.nextStatus,
      idempotencyKey,
    });
    return { ok: true, taskId, status: input.nextStatus };
  } catch (error) {
    return mapTaskMutationError(error, input.onKernelError);
  }
}
