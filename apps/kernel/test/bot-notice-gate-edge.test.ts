// SPDX-License-Identifier: AGPL-3.0-only
// The notice gate at the HTTP edge of the meeting bot's pieces (#7106, ADR-0052: no audio is stored before the notice): a piece the recorder's confirmation does not cover is refused before its body is read. The
// decision is plain arithmetic on two ages (the confirmation's and the piece's start), so no clock of the bot's is compared with the database's.
import { describe, expect, it } from 'vitest';
import { noticeRefusalAtEdge, type BotVerified } from '../src/auth-bot.ts';

const facts = (noticeAgeMs: number | null): BotVerified => ({
  orgId: '0b9e3c34-6a52-4c1e-9d1f-2f6f1f2a7c11',
  sessionId: '1b9e3c34-6a52-4c1e-9d1f-2f6f1f2a7c11',
  meetingId: '2b9e3c34-6a52-4c1e-9d1f-2f6f1f2a7c11',
  userId: '3b9e3c34-6a52-4c1e-9d1f-2f6f1f2a7c11',
  noticeAgeMs,
});

describe('noticeRefusalAtEdge', () => {
  it('refuses every piece while the notice is not confirmed, whatever the piece claims', () => {
    expect(noticeRefusalAtEdge(facts(null), 0, 0)).toBe('BOT_NOTICE_PENDING');
    expect(noticeRefusalAtEdge(facts(null), 600_000, 5_000)).toBe('BOT_NOTICE_PENDING');
  });

  it('refuses a piece that began before the confirmation and lets one that began after it go on', () => {
    // Confirmed thirty seconds ago.
    expect(noticeRefusalAtEdge(facts(30_000), 40_000, 0)).toBe('BOT_PIECE_BEFORE_NOTICE');
    expect(noticeRefusalAtEdge(facts(30_000), 20_000, 0)).toBeNull();
    // A piece that began exactly at the click is the one the click covers.
    expect(noticeRefusalAtEdge(facts(30_000), 30_000, 0)).toBeNull();
    expect(noticeRefusalAtEdge(facts(30_000), 30_001, 0)).toBe('BOT_PIECE_BEFORE_NOTICE');
  });

  it('counts the time the kernel has had the request against the piece, and never a negative time', () => {
    // Claims twenty seconds, and the kernel held it for twenty more: it began forty seconds ago.
    expect(noticeRefusalAtEdge(facts(30_000), 20_000, 20_000)).toBe('BOT_PIECE_BEFORE_NOTICE');
    expect(noticeRefusalAtEdge(facts(30_000), 20_000, 5_000)).toBeNull();
    expect(noticeRefusalAtEdge(facts(30_000), 20_000, -5_000)).toBeNull();
  });
});
