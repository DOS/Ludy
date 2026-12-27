// SPDX-License-Identifier: AGPL-3.0-only
// Shared org-level marketing guard-pause and daily/monthly cap deferral helpers (#13215, #13305).
import { createHash } from 'node:crypto';
import { vietnamDayBounds, vietnamToday } from '@ludy/kernel-contract';
import { isVietnamQuietHour, nextActiveWindowAfterQuietHours } from './journey-graph.ts';

export const DEFER_GUARD_PAUSED_MS = 6 * 60 * 60_000;
export const DEFER_CAP_JITTER_MIN_MS = 60_000;
export const DEFER_CAP_JITTER_SPAN_MS = 9 * 60_000;
export const BULK_CAP_DEFER_LIMIT = 200;

export type EmailOrgCapDeferReason = 'guard_paused' | 'daily_cap' | 'monthly_cap';

export type CapDeferQuietHours = {
  enabled: boolean;
  startHour: number;
  endHour: number;
};

// Deterministic 1..10 minute spread per enrollment id to prevent thundering herds at midnight or quiet-hours end.
export function capDeferJitterMs(enrollmentId: string): number {
  const hashInt = createHash('sha256').update(enrollmentId, 'utf8').digest().readUInt32BE(0);
  return DEFER_CAP_JITTER_MIN_MS + (hashInt % (DEFER_CAP_JITTER_SPAN_MS + 1));
}

export function capDeferBaseWakeAt(now: Date, reason: EmailOrgCapDeferReason): Date {
  if (reason === 'guard_paused') {
    return new Date(now.getTime() + DEFER_GUARD_PAUSED_MS);
  }
  return vietnamDayBounds(vietnamToday(now)).end;
}

export function computeCapDeferWakeAt(
  now: Date,
  reason: EmailOrgCapDeferReason,
  enrollmentId: string,
  quietHours?: CapDeferQuietHours,
): Date {
  const jitter = capDeferJitterMs(enrollmentId);
  let base = capDeferBaseWakeAt(now, reason);
  if (quietHours?.enabled && isVietnamQuietHour(base, quietHours.startHour, quietHours.endHour)) {
    base = nextActiveWindowAfterQuietHours(base, quietHours.startHour, quietHours.endHour);
  }
  let wakeAt = new Date(base.getTime() + jitter);
  if (quietHours?.enabled && isVietnamQuietHour(wakeAt, quietHours.startHour, quietHours.endHour)) {
    wakeAt = new Date(
      nextActiveWindowAfterQuietHours(wakeAt, quietHours.startHour, quietHours.endHour).getTime() + jitter,
    );
  }
  return wakeAt;
}
