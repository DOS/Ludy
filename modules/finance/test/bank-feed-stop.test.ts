// SPDX-License-Identifier: AGPL-3.0-only
// When a bank feed has stopped in a way that needs a person (#6549): the kinds told at once on the turn from fine to bad, and the two told only when the trouble has lasted 6 hours.
import { describe, expect, it } from 'vitest';
import { BANK_FEED_STOP_AFTER_A_WHILE, BANK_FEED_STOP_AT_ONCE, STOP_AFTER_HOURS, bankFeedTurnedBad } from '../src/domain/bank-feed-stop.ts';

const HOUR = 60 * 60 * 1000;
const start = new Date('2026-12-01T05:30:00Z');
const at = (hours: number) => new Date(start.getTime() + hours * HOUR);
const state = (outcome: string | null, hours: number | null = null) => ({ outcome, outcomeAt: hours === null ? null : at(hours) });

describe('the kinds', () => {
  it('splits the closed kinds into those told at once and those told after a while', () => {
    expect([...BANK_FEED_STOP_AT_ONCE].sort()).toEqual(['bad_page', 'clock', 'config', 'credentials', 'too_many_lines']);
    expect([...BANK_FEED_STOP_AFTER_A_WHILE].sort()).toEqual(['rate_limited', 'upstream']);
    expect(STOP_AFTER_HOURS).toBe(6);
  });
});

describe('the turn from fine to bad, told at once', () => {
  it('is told when a feed first fails in a way a person must act on, from no pull yet or after a good one', () => {
    for (const kind of BANK_FEED_STOP_AT_ONCE) {
      expect(bankFeedTurnedBad(state(null), state(kind, 1)), kind).toBe(true);
      expect(bankFeedTurnedBad(state('ok', 1), state(kind, 2)), kind).toBe(true);
    }
  });

  it('is not told again for the same state, or for another such kind after it', () => {
    expect(bankFeedTurnedBad(state('credentials', 2), state('credentials', 3))).toBe(false);
    expect(bankFeedTurnedBad(state('credentials', 2), state('clock', 3))).toBe(false);
  });

  it('is told when a failure that heals turns into one that does not', () => {
    expect(bankFeedTurnedBad(state('upstream', 1), state('credentials', 2))).toBe(true);
    expect(bankFeedTurnedBad(state('rate_limited', 1), state('config', 25))).toBe(true);
  });

  it('is told again after a good pull in between', () => {
    expect(bankFeedTurnedBad(state('ok', 10), state('credentials', 11))).toBe(true);
  });
});

describe('a rate limit or an upstream answer, told once the trouble has lasted 6 hours', () => {
  it('is a blip when it is the first failure, whatever the time since the last good pull (the feed pulls once a day)', () => {
    for (const kind of BANK_FEED_STOP_AFTER_A_WHILE) {
      expect(bankFeedTurnedBad(state(null), state(kind, 1)), kind).toBe(false);
      expect(bankFeedTurnedBad(state('ok', 0), state(kind, 24)), kind).toBe(false);
    }
  });

  it('is a blip when the pull before failed the same way less than 6 hours earlier (a retry)', () => {
    expect(bankFeedTurnedBad(state('upstream', 0), state('upstream', 0.05))).toBe(false);
    expect(bankFeedTurnedBad(state('upstream', 0), state('rate_limited', 5.99))).toBe(false);
  });

  it('is told when the pull before failed the same way 6 hours or more earlier, and again by every later pull of the same trouble', () => {
    for (const kind of BANK_FEED_STOP_AFTER_A_WHILE) {
      expect(bankFeedTurnedBad(state(kind, 0), state(kind, 6)), kind).toBe(true);
      expect(bankFeedTurnedBad(state(kind, 0), state(kind, 24)), kind).toBe(true);
    }
    expect(bankFeedTurnedBad(state('upstream', 0), state('rate_limited', 24))).toBe(true);
    // Finance's dispatch writes one notice for all of them (it keys the notice by the connection and its last good pull).
    expect(bankFeedTurnedBad(state('upstream', 24), state('upstream', 48))).toBe(true);
  });

  it('starts over after a good pull, and is not told when a person-must-act kind came before it', () => {
    expect(bankFeedTurnedBad(state('ok', 30), state('upstream', 55))).toBe(false);
    expect(bankFeedTurnedBad(state('credentials', 0), state('upstream', 24))).toBe(false);
  });
});

describe('what is not a pull', () => {
  it('is nothing for a good pull or a kind this version does not know', () => {
    expect(bankFeedTurnedBad(state('credentials', 1), state('ok', 2))).toBe(false);
    expect(bankFeedTurnedBad(state('ok', 1), state('something_new', 2))).toBe(false);
    expect(bankFeedTurnedBad(state(null), state(null))).toBe(false);
  });
});
