// SPDX-License-Identifier: AGPL-3.0-only
// The keyset of `meetings.link.by_target` (#9579): the cursor's timestamp is cast to timestamptz by the query, so the input refuses what the database cannot hold (year 0000, a long string, an offset form) and
// the answer's `sortAt` is a timestamp. Without `keyset` the input is the one it was.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { zMeetingOfTarget, zMeetingsOfTargetInput } from '../src/meetings.ts';

const BASE = { kind: 'deal' as const, targetId: randomUUID() };
const before = (at: string) => ({ ...BASE, keyset: { before: { at, linkId: randomUUID() } } });

describe('meetings.link.by_target keyset input (#9579)', () => {
  it('takes the input of before (no keyset), an empty keyset and a cursor', () => {
    expect(zMeetingsOfTargetInput.safeParse(BASE).success).toBe(true);
    expect(zMeetingsOfTargetInput.safeParse({ ...BASE, limit: 50 }).success).toBe(true);
    expect(zMeetingsOfTargetInput.safeParse({ ...BASE, keyset: {} }).success).toBe(true);
    expect(zMeetingsOfTargetInput.safeParse(before('2026-06-01T00:00:00.123456Z')).success).toBe(true);
    expect(zMeetingsOfTargetInput.safeParse(before('0001-01-01T00:00:00Z')).success).toBe(true);
    expect(zMeetingsOfTargetInput.safeParse(before('9999-12-31T23:59:59.999999Z')).success).toBe(true);
  });

  it('refuses a cursor time the database cannot hold or that is not a time: year 0000, an offset form, a long string, text', () => {
    expect(zMeetingsOfTargetInput.safeParse(before('0000-01-01T00:00:00Z')).success).toBe(false);
    expect(zMeetingsOfTargetInput.safeParse(before('2026-06-01T00:00:00+07:00')).success).toBe(false);
    expect(zMeetingsOfTargetInput.safeParse(before(`2026-06-01T00:00:00.${'1'.repeat(80)}Z`)).success).toBe(false);
    expect(zMeetingsOfTargetInput.safeParse(before('not a time')).success).toBe(false);
    expect(zMeetingsOfTargetInput.safeParse({ ...BASE, keyset: { before: { at: '2026-06-01T00:00:00Z', linkId: 'x' } } }).success).toBe(false);
    expect(zMeetingsOfTargetInput.safeParse({ ...BASE, keyset: { after: {} } }).success).toBe(false);
  });

  it('takes `onlyOpenItems` (#12260) as an optional boolean beside the keyset, and refuses anything else', () => {
    expect(zMeetingsOfTargetInput.safeParse({ ...BASE, onlyOpenItems: true }).success).toBe(true);
    expect(zMeetingsOfTargetInput.safeParse({ ...BASE, onlyOpenItems: false, keyset: {} }).success).toBe(true);
    expect(zMeetingsOfTargetInput.safeParse({ ...before('2026-06-01T00:00:00Z'), limit: 2, onlyOpenItems: true }).success).toBe(true);
    for (const bad of ['yes', 1, null, {}, []]) expect(zMeetingsOfTargetInput.safeParse({ ...BASE, onlyOpenItems: bad }).success).toBe(false);
    expect(zMeetingsOfTargetInput.safeParse({ ...BASE, onlyOpenItem: true }).success).toBe(false);
    // The parsed input without the flag has no such key: the unchanged input stays unchanged.
    expect('onlyOpenItems' in zMeetingsOfTargetInput.parse(BASE)).toBe(false);
  });

  it('types the answer\'s sortAt as a timestamp, and leaves it out of the answer without a keyset', () => {
    const row = { linkId: randomUUID(), meetingId: randomUUID(), title: 'Họp', startedAt: null, status: 'ready', visibility: 'org', recorderUserId: randomUUID() };
    expect(zMeetingOfTarget.safeParse(row).success).toBe(true);
    expect(zMeetingOfTarget.safeParse({ ...row, sortAt: '2026-06-01T00:00:00.000000Z' }).success).toBe(true);
    expect(zMeetingOfTarget.safeParse({ ...row, sortAt: 'tomorrow' }).success).toBe(false);
  });
});
