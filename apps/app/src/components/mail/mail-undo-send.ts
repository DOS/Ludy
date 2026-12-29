// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic Undo Send grace-period state controller for Ludy Mail (#13801).
// Guarantees:
// - Cancelling before the grace delay elapses invokes onCancel(payload) once and NEVER calls onFlush.
// - Flushing (timer expiry, Send Now, mailbox switch, or route unmount) invokes onFlush(payload) once
//   and NEVER calls onCancel.
// - Zero silent drops: callers attach beforeunload while pending and call flush() on SPA unmount.

export const MAIL_UNDO_SEND_DELAY_MS = 6_000;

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
