// SPDX-License-Identifier: AGPL-3.0-only
// The call that makes a meeting takes the caller's own key for a repeat of the call (#5866), and the command's input never holds it.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { zMeetingCreate, zMeetingCreateCall } from '../src/meetings.ts';

const BODY = { title: 'Họp tuần', consentMethod: 'told_at_start' as const };

describe('meetings.create call', () => {
  it('takes no key (a new meeting at each call, as before) or a key that is a UUID', () => {
    expect(zMeetingCreateCall.safeParse(BODY).success).toBe(true);
    expect(zMeetingCreateCall.safeParse({ ...BODY, idempotencyKey: randomUUID() }).success).toBe(true);
  });

  it('refuses a key that is not a UUID, and any other unknown field', () => {
    expect(zMeetingCreateCall.safeParse({ ...BODY, idempotencyKey: 'abc' }).success).toBe(false);
    expect(zMeetingCreateCall.safeParse({ ...BODY, idempotencyKey: '' }).success).toBe(false);
    expect(zMeetingCreateCall.safeParse({ ...BODY, other: 1 }).success).toBe(false);
  });

  it('keeps the command input strict: the key is the runtime\'s, never part of the command', () => {
    expect(zMeetingCreate.safeParse(BODY).success).toBe(true);
    expect(zMeetingCreate.safeParse({ ...BODY, idempotencyKey: randomUUID() }).success).toBe(false);
  });

  it('keeps every default and rule of the input: the same title limit and consent method', () => {
    const parsed = zMeetingCreateCall.parse({ ...BODY, idempotencyKey: randomUUID() });
    expect(parsed.language).toBe('vi');
    expect(parsed.visibility).toBe('attendees');
    expect(zMeetingCreateCall.safeParse({ ...BODY, title: 'x'.repeat(201) }).success).toBe(false);
    expect(zMeetingCreateCall.safeParse({ ...BODY, consentMethod: 'platform_notice' }).success).toBe(false);
  });
});
