// SPDX-License-Identifier: AGPL-3.0-only
// eSign Slice 81 (#8503): pure checks of a scheduled send time and of a missed schedule.
import { describe, expect, it } from 'vitest';
import {
  SIGN_SCHEDULE_GRACE_HOURS,
  SIGN_SCHEDULE_MAX_DAYS,
  SIGN_SCHEDULE_MIN_LEAD_MINUTES,
  zSignEnvelopeScheduleSendInput,
  zSignEnvelopeScheduledSendFailInput,
  zSignEnvelopeScheduledSendRunInput,
} from '@ludy/kernel-contract';
import {
  SIGN_SCHEDULED_SEND_FAILED_KIND,
  hashScheduledSendContent,
  isScheduleMissed,
  resolveScheduledSendNow,
  scheduleTimeError,
  signCommands,
  withScheduledSendClock,
} from '../src/index.ts';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const NOW = new Date('2027-05-24T02:00:00.000Z');

const at = (offsetMs: number) => new Date(NOW.getTime() + offsetMs);

describe('scheduleTimeError (#8503)', () => {
  it('accepts a time between the minimum lead and the 60 day limit', () => {
    expect(scheduleTimeError(at(SIGN_SCHEDULE_MIN_LEAD_MINUTES * MINUTE_MS), NOW, null)).toBeNull();
    expect(scheduleTimeError(at(3 * HOUR_MS), NOW, null)).toBeNull();
    expect(scheduleTimeError(at(SIGN_SCHEDULE_MAX_DAYS * DAY_MS), NOW, null)).toBeNull();
  });

  it('refuses a time in the past or closer than the minimum lead', () => {
    expect(scheduleTimeError(at(-MINUTE_MS), NOW, null)).toBe('SIGN_SCHEDULE_TOO_SOON');
    expect(scheduleTimeError(NOW, NOW, null)).toBe('SIGN_SCHEDULE_TOO_SOON');
    expect(scheduleTimeError(at(SIGN_SCHEDULE_MIN_LEAD_MINUTES * MINUTE_MS - 1), NOW, null)).toBe('SIGN_SCHEDULE_TOO_SOON');
    expect(scheduleTimeError(new Date('not a date'), NOW, null)).toBe('SIGN_SCHEDULE_TOO_SOON');
  });

  it('refuses a time more than 60 days ahead', () => {
    expect(SIGN_SCHEDULE_MAX_DAYS).toBe(60);
    expect(scheduleTimeError(at(SIGN_SCHEDULE_MAX_DAYS * DAY_MS + 1), NOW, null)).toBe('SIGN_SCHEDULE_TOO_FAR');
  });

  it('refuses a time at or after the envelope expiry, given as a Date or a string', () => {
    const expires = at(2 * DAY_MS);
    expect(scheduleTimeError(at(DAY_MS), NOW, expires)).toBeNull();
    expect(scheduleTimeError(expires, NOW, expires)).toBe('SIGN_SCHEDULE_AFTER_EXPIRY');
    expect(scheduleTimeError(at(3 * DAY_MS), NOW, expires.toISOString())).toBe('SIGN_SCHEDULE_AFTER_EXPIRY');
  });
});

describe('isScheduleMissed (#8503)', () => {
  it('is false up to the grace window and true after it', () => {
    const scheduled = NOW;
    expect(isScheduleMissed(scheduled, NOW)).toBe(false);
    expect(isScheduleMissed(scheduled, at(SIGN_SCHEDULE_GRACE_HOURS * HOUR_MS))).toBe(false);
    expect(isScheduleMissed(scheduled, at(SIGN_SCHEDULE_GRACE_HOURS * HOUR_MS + 1))).toBe(true);
  });
});

describe('scheduled send commands (#8503)', () => {
  const byName = new Map(signCommands.map((c) => [c.name, c]));

  it('registers the member commands for writers and the run and fail commands for the system only', () => {
    expect(byName.get('sign.envelope.schedule_send')?.access).not.toBe('system');
    expect(byName.get('sign.envelope.cancel_scheduled_send')?.access).not.toBe('system');
    expect(byName.get('sign.envelope.scheduled_send_run')?.access).toBe('system');
    expect(byName.get('sign.envelope.scheduled_send_fail')?.access).toBe('system');
  });

  it('uses a notification kind the kernel accepts', () => {
    expect(SIGN_SCHEDULED_SEND_FAILED_KIND).toBe('sign.scheduled_send_failed');
  });

  it('takes an ISO time with an offset and refuses free text or unknown codes', () => {
    const envelopeId = '22222222-3333-4444-8555-666666666601';
    expect(zSignEnvelopeScheduleSendInput.safeParse({ envelopeId, sendAt: '2027-05-24T09:00:00+07:00' }).success).toBe(true);
    expect(zSignEnvelopeScheduleSendInput.safeParse({ envelopeId, sendAt: 'tomorrow morning' }).success).toBe(false);
    expect(zSignEnvelopeScheduleSendInput.safeParse({ envelopeId, sendAt: '2027-05-24T09:00:00+07:00', note: 'x' }).success).toBe(
      false,
    );
    expect(
      zSignEnvelopeScheduledSendFailInput.safeParse({
        envelopeId,
        scheduledSendAt: '2027-05-24T02:00:00.000Z',
        errorCode: 'SIGN_SCHEDULE_CONTENT_CHANGED',
      }).success,
    ).toBe(true);
    expect(
      zSignEnvelopeScheduledSendFailInput.safeParse({
        envelopeId,
        scheduledSendAt: '2027-05-24T02:00:00.000Z',
        errorCode: 'anything else',
      }).success,
    ).toBe(false);
    // scheduled_send_run accepts strictly { envelopeId } with no clock override field on the command input.
    const runSchema = byName.get('sign.envelope.scheduled_send_run')?.input ?? zSignEnvelopeScheduledSendRunInput;
    expect(runSchema.safeParse({ envelopeId }).success).toBe(true);
    expect(runSchema.safeParse({ envelopeId, now: '2027-05-24T02:00:00.000Z' }).success).toBe(false);
  });

  it('provides an injected clock helper without command-input overrides (#8588)', async () => {
    const fallback = new Date('2027-05-24T00:00:00.000Z');
    const t1 = new Date('2027-05-24T03:00:00.000Z');
    const t2 = new Date('2027-05-24T06:00:00.000Z');
    expect(resolveScheduledSendNow(fallback)).toBe(fallback);

    // Overlapping calls sharing a clock keep it active until the last call finishes, and nested scopes restore cleanly.
    const [seenA, seenB] = await Promise.all([
      withScheduledSendClock(
        () => t1,
        async () => {
          await Promise.resolve();
          return resolveScheduledSendNow(fallback);
        },
      ),
      withScheduledSendClock(
        () => t1,
        async () => {
          await Promise.resolve();
          const nested = await withScheduledSendClock(
            () => t2,
            async () => resolveScheduledSendNow(fallback),
          );
          expect(nested).toBe(t2);
          return resolveScheduledSendNow(fallback);
        },
      ),
    ]);
    expect(seenA).toBe(t1);
    expect(seenB).toBe(t1);
    expect(resolveScheduledSendNow(fallback)).toBe(fallback);
  });

  it('folds reminder cadence and custom note into the 64-hex scheduled-send content hash (#8588)', () => {
    const approvalHash = 'a'.repeat(64);
    const base = {
      auto_remind_cadence_enabled: false,
      reminder_first_days: 3,
      reminder_repeat_days: 3,
      reminder_max_count: 3,
      reminder_custom_note: null,
    };
    const h0 = hashScheduledSendContent(approvalHash, base);
    expect(h0).toMatch(/^[0-9a-f]{64}$/);
    expect(hashScheduledSendContent(approvalHash, { ...base })).toBe(h0);
    expect(hashScheduledSendContent('b'.repeat(64), base)).not.toBe(h0);
    expect(hashScheduledSendContent(approvalHash, { ...base, auto_remind_cadence_enabled: true })).not.toBe(h0);
    expect(hashScheduledSendContent(approvalHash, { ...base, reminder_first_days: 2 })).not.toBe(h0);
    expect(hashScheduledSendContent(approvalHash, { ...base, reminder_repeat_days: 5 })).not.toBe(h0);
    expect(hashScheduledSendContent(approvalHash, { ...base, reminder_max_count: 1 })).not.toBe(h0);
    expect(hashScheduledSendContent(approvalHash, { ...base, reminder_custom_note: 'Please sign early' })).not.toBe(h0);
  });
});
