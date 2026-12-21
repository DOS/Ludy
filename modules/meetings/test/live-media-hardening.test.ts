// SPDX-License-Identifier: AGPL-3.0-only
// Hardening of live pieces, their assembly and the sealed media record (#11048): one lock key per meeting whatever the id casing, extension tokens never reading
// wrapped piece keys, a deterministic clock, a strict leftOut list and a prototype-safe extension table.
import { describe, expect, it } from 'vitest';
import { DomainError } from '@ludy/kernel-runtime';
import { assertLeftOutIntegrity, clockNow, liveAssemblePlan } from '../src/live-assemble.ts';
import { mediaExtension, meetingMediaLockKey, normalizeUuid } from '../src/media-record.ts';

const ORG = '0B6C5E3A-1F2D-4C3B-9A8E-7D6C5B4A3F2E';
const MEETING = 'A1B2C3D4-E5F6-4A7B-8C9D-0E1F2A3B4C5D';

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    if (error instanceof DomainError) return error.code;
    throw error;
  }
  return undefined;
}

describe('meeting media lock key', () => {
  it('is the same key for mixed-case and lower-case org and meeting ids', () => {
    const lower = meetingMediaLockKey(ORG.toLowerCase(), MEETING.toLowerCase());
    expect(meetingMediaLockKey(ORG, MEETING)).toBe(lower);
    expect(meetingMediaLockKey(ORG.toLowerCase(), MEETING)).toBe(lower);
    expect(lower).toBe(`meetings.live:${ORG.toLowerCase()}:${MEETING.toLowerCase()}`);
  });

  it('normalizes a uuid to its trimmed lower-case spelling', () => {
    expect(normalizeUuid(` ${MEETING} `)).toBe(MEETING.toLowerCase());
  });
});

describe('mediaExtension', () => {
  it('maps known containers', () => {
    expect(mediaExtension('audio/webm', 'audio')).toBe('webm');
    expect(mediaExtension('video/mp4', 'video')).toBe('mp4');
  });

  it('never reads Object.prototype for a content type such as toString or __proto__', () => {
    expect(mediaExtension('toString', 'audio')).toBe('bin');
    expect(mediaExtension('__proto__', 'audio')).toBe('bin');
    expect(mediaExtension('constructor', 'video')).toBe('mp4');
    expect(mediaExtension('hasOwnProperty', 'video')).toBe('mp4');
  });
});

describe('clockNow', () => {
  it('uses ctx.now when it is a real instant', () => {
    const now = new Date('2026-12-21T03:00:00.000Z');
    expect(clockNow({ now })).toBe(now);
  });

  it('falls back to the wall clock when ctx.now is missing or invalid', () => {
    const before = Date.now();
    expect(clockNow({}).getTime()).toBeGreaterThanOrEqual(before);
    expect(Number.isFinite(clockNow({ now: new Date(Number.NaN) }).getTime())).toBe(true);
    expect(Number.isFinite(clockNow({ now: 'yesterday' }).getTime())).toBe(true);
  });
});

describe('assertLeftOutIntegrity', () => {
  it('accepts an empty list and distinct non-zero pieces', () => {
    expect(codeOf(() => assertLeftOutIntegrity([]))).toBeUndefined();
    expect(codeOf(() => assertLeftOutIntegrity([3, 7, 12]))).toBeUndefined();
  });

  it('refuses piece 0, which holds the container header', () => {
    expect(codeOf(() => assertLeftOutIntegrity([0]))).toBe('LIVE_FIRST_PIECE_MISSING');
    expect(codeOf(() => assertLeftOutIntegrity([4, 0]))).toBe('LIVE_FIRST_PIECE_MISSING');
  });

  it('refuses a piece listed twice', () => {
    expect(codeOf(() => assertLeftOutIntegrity([5, 5]))).toBe('LIVE_PIECES_CHANGED');
    expect(codeOf(() => assertLeftOutIntegrity([2, 9, 2]))).toBe('LIVE_PIECES_CHANGED');
  });
});

describe('meetings.live.assemble_plan', () => {
  it('refuses an extension token with 403 FORBIDDEN before reading anything', async () => {
    const trx = new Proxy(
      {},
      {
        get() {
          throw new Error('the plan must not read the database for an extension token');
        },
      },
    );
    const ctx = {
      orgId: ORG.toLowerCase(),
      actor: { type: 'user', userId: '11111111-1111-4111-8111-111111111111', extension: { tokenId: '22222222-2222-4222-8222-222222222222' } },
      trx,
    } as unknown as Parameters<typeof liveAssemblePlan.handler>[0];
    await expect(liveAssemblePlan.handler(ctx, { meetingId: MEETING.toLowerCase() })).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
  });
});
