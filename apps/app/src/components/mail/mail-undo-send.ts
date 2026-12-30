// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic Undo Send grace-period state controller for Ludy Mail (#13801).
// Guarantees:
// - Cancelling before the grace delay elapses invokes onCancel(payload) once and NEVER calls onFlush.
// - Flushing (timer expiry, Send Now, mailbox switch, or route unmount) invokes onFlush(payload) once
//   and NEVER calls onCancel.
// - Zero silent drops: callers attach beforeunload while pending and call flush() on SPA unmount.

import { mergeSavedAttachments } from './mail-mappers.ts';
import type { MailComposerDraft, MailDraftVisibility } from './types.ts';

export const MAIL_UNDO_SEND_DELAY_MS = 6_000;

export interface SavedDraftMetadata {
  draftId: string;
  threadId: string | null;
  draftVersion: number;
  draftContentHash: string;
  confirmedVisibility?: MailDraftVisibility | undefined;
  attachments: MailComposerDraft['attachments'];
}

/**
 * Merges a draft snapshot with newer server-saved metadata recorded while a save was in flight.
 * Shared by Undo restore and failed-send recovery so neither path ever creates a duplicate draft
 * or regresses draftVersion.
 */
export function pickNewerSavedDraft(
  tokenEntry: SavedDraftMetadata | undefined,
  sessionEntry: SavedDraftMetadata | undefined,
): SavedDraftMetadata | undefined {
  if (!tokenEntry) return sessionEntry;
  if (!sessionEntry) return tokenEntry;
  if (tokenEntry.draftId === sessionEntry.draftId) {
    return tokenEntry.draftVersion > sessionEntry.draftVersion ? tokenEntry : sessionEntry;
  }
  return sessionEntry;
}

export function mergeDraftWithSavedMetadata(
  baseDraft: MailComposerDraft,
  latestSaved: SavedDraftMetadata | undefined,
  removedKeys?: ReadonlySet<string> | undefined,
): MailComposerDraft {
  if (!latestSaved || (baseDraft.draftId && baseDraft.draftId !== latestSaved.draftId)) {
    return baseDraft;
  }
  return {
    ...baseDraft,
    draftId: latestSaved.draftId,
    threadId: baseDraft.threadId ?? latestSaved.threadId,
    draftVersion: Math.max(baseDraft.draftVersion, latestSaved.draftVersion),
    draftContentHash:
      latestSaved.draftVersion >= baseDraft.draftVersion
        ? latestSaved.draftContentHash
        : baseDraft.draftContentHash,
    confirmedVisibility:
      latestSaved.draftVersion >= baseDraft.draftVersion
        ? (latestSaved.confirmedVisibility ?? baseDraft.confirmedVisibility)
        : baseDraft.confirmedVisibility,
    attachments: mergeSavedAttachments(baseDraft.attachments, latestSaved.attachments, removedKeys),
  };
}

export interface FailedUndoSendRecord<TMeta = unknown> {
  id: number;
  mailboxId: string;
  subject: string;
  errorMessage: string;
  cancelled?: boolean | undefined;
  meta: TMeta;
}

export function upsertFailedUndoSend<TMeta>(
  list: readonly FailedUndoSendRecord<TMeta>[],
  entry: FailedUndoSendRecord<TMeta>,
): FailedUndoSendRecord<TMeta>[] {
  const withoutSame = list.filter((item) => item.id !== entry.id);
  return [...withoutSame, entry];
}

export function removeFailedUndoSend<TMeta>(
  list: readonly FailedUndoSendRecord<TMeta>[],
  id: number,
): FailedUndoSendRecord<TMeta>[] {
  return list.filter((item) => item.id !== id);
}

// In-memory store keyed by userId + orgSlug so a send that fails after leaving Mail (or switching orgs)
// is never discarded silently, never leaks across users on SPA sign-out/re-login, and reappears immediately
// when the same user returns to that org's Mail.
let nextUndoSendRecordId = 1;
const failedUndoSendsByScope = new Map<string, FailedUndoSendRecord<unknown>[]>();
const failedUndoSendListeners = new Set<() => void>();

export function allocateUndoSendRecordId(): number {
  return nextUndoSendRecordId++;
}

function makeScopeKey(userId: string | null | undefined, orgSlug: string): string | null {
  const uid = userId?.trim();
  const slug = orgSlug.trim();
  if (!uid || !slug) return null;
  return `${uid}\0${slug}`;
}

function emitFailedUndoSends(): void {
  for (const listener of failedUndoSendListeners) listener();
}

export function getFailedUndoSendsForOrg<TMeta>(
  userId: string | null | undefined,
  orgSlug: string,
): FailedUndoSendRecord<TMeta>[] {
  const key = makeScopeKey(userId, orgSlug);
  if (!key) return [];
  return (failedUndoSendsByScope.get(key) ?? []) as FailedUndoSendRecord<TMeta>[];
}

export function saveFailedUndoSendForOrg<TMeta>(
  userId: string | null | undefined,
  orgSlug: string,
  entry: FailedUndoSendRecord<TMeta>,
): void {
  const key = makeScopeKey(userId, orgSlug);
  if (!key) return;
  const current = (failedUndoSendsByScope.get(key) ?? []) as FailedUndoSendRecord<TMeta>[];
  failedUndoSendsByScope.set(key, upsertFailedUndoSend(current, entry) as FailedUndoSendRecord<unknown>[]);
  emitFailedUndoSends();
}

export function deleteFailedUndoSendForOrg(
  userId: string | null | undefined,
  orgSlug: string,
  id: number,
): void {
  const key = makeScopeKey(userId, orgSlug);
  if (!key) return;
  const current = failedUndoSendsByScope.get(key);
  if (!current) return;
  const next = removeFailedUndoSend(current, id);
  if (next.length === 0) failedUndoSendsByScope.delete(key);
  else failedUndoSendsByScope.set(key, next);
  emitFailedUndoSends();
}

export function subscribeFailedUndoSends(listener: () => void): () => void {
  failedUndoSendListeners.add(listener);
  return () => {
    failedUndoSendListeners.delete(listener);
  };
}

export type MailUndoSendStatus = 'pending' | 'cancelled' | 'flushed';

export interface MailUndoSendEntry<T> {
  readonly id: number;
  readonly payload: T;
  readonly scheduledAt: number;
  readonly sendAt: number;
  readonly delayMs: number;
}

export interface MailUndoSendController<T> {
  readonly entry: MailUndoSendEntry<T>;
  status: () => MailUndoSendStatus;
  remainingSeconds: (now?: number) => number;
  cancel: () => boolean;
  flush: () => boolean;
  dispose: () => void;
}

interface TimerApi {
  setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
  now: () => number;
}

const DEFAULT_TIMERS: TimerApi = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle),
  now: () => Date.now(),
};

let nextUndoSendId = 1;

export function remainingUndoSeconds(sendAt: number, now: number): number {
  const remainingMs = Math.max(0, sendAt - now);
  return Math.ceil(remainingMs / 1000);
}

/**
 * Creates a single-shot Undo Send controller that holds `payload` for `delayMs` (default 6s).
 * Double-clicking Undo, racing Send Now with timer expiry, or unmounting can never fire twice.
 */
export function createUndoSendController<T>(options: {
  payload: T;
  delayMs?: number | undefined;
  onFlush: (payload: T) => void;
  onCancel: (payload: T) => void;
  timers?: TimerApi | undefined;
}): MailUndoSendController<T> {
  const timers = options.timers ?? DEFAULT_TIMERS;
  const delayMs = Math.max(0, options.delayMs ?? MAIL_UNDO_SEND_DELAY_MS);
  const scheduledAt = timers.now();
  const entry: MailUndoSendEntry<T> = {
    id: nextUndoSendId++,
    payload: options.payload,
    scheduledAt,
    sendAt: scheduledAt + delayMs,
    delayMs,
  };

  let currentStatus: MailUndoSendStatus = 'pending';
  let timerHandle: ReturnType<typeof setTimeout> | null = timers.setTimeout(() => {
    timerHandle = null;
    if (currentStatus !== 'pending') return;
    currentStatus = 'flushed';
    options.onFlush(entry.payload);
  }, delayMs);

  const clearPendingTimer = () => {
    if (timerHandle !== null) {
      timers.clearTimeout(timerHandle);
      timerHandle = null;
    }
  };

  return {
    entry,
    status: () => currentStatus,
    remainingSeconds: (now = timers.now()) =>
      currentStatus === 'pending' ? remainingUndoSeconds(entry.sendAt, now) : 0,
    cancel: () => {
      if (currentStatus !== 'pending') return false;
      currentStatus = 'cancelled';
      clearPendingTimer();
      options.onCancel(entry.payload);
      return true;
    },
    flush: () => {
      if (currentStatus !== 'pending') return false;
      currentStatus = 'flushed';
      clearPendingTimer();
      options.onFlush(entry.payload);
      return true;
    },
    dispose: () => {
      // Safe cleanup that never leaves an orphan timer and never silently drops a pending email.
      if (currentStatus !== 'pending') {
        clearPendingTimer();
        return;
      }
      currentStatus = 'flushed';
      clearPendingTimer();
      options.onFlush(entry.payload);
    },
  };
}
