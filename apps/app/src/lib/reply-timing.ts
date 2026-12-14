// SPDX-License-Identifier: AGPL-3.0-only
// Idle-safe reply handling timer (#7951): distinguishes wall-clock elapsed time (from opening a thread or
// viewing a live AI draft until deciding/sending) from active handling time (excluding hidden tabs,
// blurred windows, laptop sleep gaps, and pauses past the inactivity cutoff). Pure TypeScript, unit tested.
import { CONVERSATION_REPLY_ACTIVE_MS_MAX, CONVERSATION_REPLY_ELAPSED_MS_MAX, clampReplyTiming } from '@ludy/kernel-contract';

// Any single gap longer than 60 seconds without pointer/keyboard/focus activity is treated as idle rather than active editing.
export const REPLY_IDLE_CUTOFF_MS = 60_000;

export interface ReplyTimingSnapshot {
  activeMs: number;
  elapsedMs: number;
}

export class ReplyHandlingTimer {
  private startedAt: number;
  private lastTickAt: number;
  private lastActivityAt: number;
  private activeMs: number;
  private visible: boolean;
  private focused: boolean;

  constructor(now: number, options?: { visible?: boolean | undefined; focused?: boolean | undefined }) {
    this.startedAt = now;
    this.lastTickAt = now;
    this.lastActivityAt = now;
    this.activeMs = 0;
    this.visible = options?.visible ?? true;
    this.focused = options?.focused ?? true;
  }

  private isEngaged(): boolean {
    return this.visible && this.focused;
  }

  private advance(now: number, creditActivity: boolean): void {
    if (!Number.isFinite(now)) return;
    const safeNow = Math.max(this.lastTickAt, now);
    if (this.isEngaged()) {
      const sinceActivity = Math.max(0, safeNow - this.lastActivityAt);
      const delta = safeNow - this.lastTickAt;
      if (delta > 0) {
        if (creditActivity) {
          // Credit up to the idle cutoff on a real user interaction so long sleep/away gaps never inflate activeMs.
          this.activeMs += Math.min(delta, REPLY_IDLE_CUTOFF_MS);
        } else {
          // On blur/hidden/snapshot without a fresh keystroke, only credit the slice before the idle cutoff elapsed.
          const remainingBeforeIdle = Math.max(0, REPLY_IDLE_CUTOFF_MS - Math.max(0, this.lastTickAt - this.lastActivityAt));
          if (sinceActivity <= REPLY_IDLE_CUTOFF_MS) {
            this.activeMs += Math.min(delta, remainingBeforeIdle);
          } else {
            this.activeMs += Math.min(delta, remainingBeforeIdle);
          }
        }
      }
    }
    this.lastTickAt = safeNow;
    if (creditActivity) {
      this.lastActivityAt = safeNow;
    }
    if (this.activeMs > CONVERSATION_REPLY_ACTIVE_MS_MAX) {
      this.activeMs = CONVERSATION_REPLY_ACTIVE_MS_MAX;
    }
  }

  markActivity(now: number): void {
    this.advance(now, true);
  }

  setVisible(visible: boolean, now: number): void {
    this.advance(now, false);
    this.visible = visible;
    this.lastTickAt = Math.max(this.lastTickAt, now);
    if (visible && this.focused) {
      this.lastActivityAt = this.lastTickAt;
    }
  }

  setFocused(focused: boolean, now: number): void {
    this.advance(now, false);
    this.focused = focused;
    this.lastTickAt = Math.max(this.lastTickAt, now);
    if (focused && this.visible) {
      this.lastActivityAt = this.lastTickAt;
    }
  }

  reset(now: number, options?: { visible?: boolean | undefined; focused?: boolean | undefined }): void {
    this.startedAt = now;
    this.lastTickAt = now;
    this.lastActivityAt = now;
    this.activeMs = 0;
    if (options?.visible !== undefined) this.visible = options.visible;
    if (options?.focused !== undefined) this.focused = options.focused;
  }

  snapshot(now: number): ReplyTimingSnapshot {
    this.advance(now, false);
    const rawElapsed = Math.max(0, Math.min(CONVERSATION_REPLY_ELAPSED_MS_MAX, Math.round(now - this.startedAt)));
    const clamped = clampReplyTiming({ activeMs: Math.round(this.activeMs), elapsedMs: rawElapsed });
    return {
      activeMs: clamped.activeMs ?? 0,
      elapsedMs: clamped.elapsedMs ?? 0,
    };
  }
}

// Compact duration parts for UI display (seconds or minutes+seconds).
export function splitDurationMs(ms: number): { unit: 'seconds' | 'minutes' | 'minutesSeconds'; minutes: number; seconds: number } {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  if (totalSeconds < 60) {
    return { unit: 'seconds', minutes: 0, seconds: totalSeconds };
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (seconds === 0) {
    return { unit: 'minutes', minutes, seconds: 0 };
  }
  return { unit: 'minutesSeconds', minutes, seconds };
}
