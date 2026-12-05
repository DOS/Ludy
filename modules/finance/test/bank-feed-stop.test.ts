// SPDX-License-Identifier: AGPL-3.0-only
// When a bank feed has stopped in a way that needs a person (#6549): the kinds told at once, the two told after 6 hours, and the turn from fine to bad that is told once.
import { describe, expect, it } from 'vitest';
import { BANK_FEED_STOP_AFTER_A_WHILE, BANK_FEED_STOP_AT_ONCE, STOP_AFTER_HOURS, bankFeedNeedsAttention, bankFeedTurnedBad } from '../src/domain/bank-feed-stop.ts';

const HOUR = 60 * 60 * 1000;
const basis = new Date('2026-12-01T00:00:00Z');
const at = (hours: number) => new Date(basis.getTime() + hours * HOUR);

describe('what needs a person', () => {
  it('is nothing before any pull and after a good one', () => {
    expect(bankFeedNeedsAttention({ outcome: null, outcomeAt: null }, basis)).toBe(false);
    expect(bankFeedNeedsAttention({ outcome: 'ok', outcomeAt: at(50) }, basis)).toBe(false);
    expect(bankFeedNeedsAttention({ outcome: 'something_new', outcomeAt: at(50) }, basis)).toBe(false);
    expect(bankFeedNeedsAttention({ outcome: 'credentials', outcomeAt: null }, basis)).toBe(false);
  });

  it('is a refused credential, clock or config, a page that cannot be read and too many lines, at once', () => {
    expect([...BANK_FEED_STOP_AT_ONCE].sort()).toEqual(['bad_page', 'clock', 'config', 'credentials', 'too_many_lines']);
    for (const outcome of BANK_FEED_STOP_AT_ONCE) expect(bankFeedNeedsAttention({ outcome, outcomeAt: at(0) }, basis), outcome).toBe(true);
  });

  it('is a rate limit or an upstream answer only after 6 hours since the last good pull', () => {
    expect(STOP_AFTER_HOURS).toBe(6);
    expect([...BANK_FEED_STOP_AFTER_A_WHILE].sort()).toEqual(['rate_limited', 'upstream']);
    for (const outcome of BANK_FEED_STOP_AFTER_A_WHILE) {
      expect(bankFeedNeedsAttention({ outcome, outcomeAt: at(0) }, basis), outcome).toBe(false);
      expect(bankFeedNeedsAttention({ outcome, outcomeAt: at(5.99) }, basis), outcome).toBe(false);
      expect(bankFeedNeedsAttention({ outcome, outcomeAt: at(6) }, basis), outcome).toBe(true);
      expect(bankFeedNeedsAttention({ outcome, outcomeAt: at(30) }, basis), outcome).toBe(true);
    }
  });
});

describe('the turn from fine to bad', () => {
  it('is told when a feed first fails in a way that needs a person, and not when it fails again the same way', () => {
    const fine = { outcome: null, outcomeAt: null };
    expect(bankFeedTurnedBad(fine, { outcome: 'credentials', outcomeAt: at(1) }, basis)).toBe(true);
    expect(bankFeedTurnedBad({ outcome: 'ok', outcomeAt: at(1) }, { outcome: 'credentials', outcomeAt: at(2) }, basis)).toBe(true);
    expect(bankFeedTurnedBad({ outcome: 'credentials', outcomeAt: at(2) }, { outcome: 'credentials', outcomeAt: at(3) }, basis)).toBe(false);
    // A different bad kind after a bad one is not a new turn: the feed was already stopped.
    expect(bankFeedTurnedBad({ outcome: 'credentials', outcomeAt: at(2) }, { outcome: 'clock', outcomeAt: at(3) }, basis)).toBe(false);
  });

  it('is told once when a rate limit or an upstream failure crosses 6 hours, not before and not again', () => {
    expect(bankFeedTurnedBad({ outcome: null, outcomeAt: null }, { outcome: 'upstream', outcomeAt: at(1) }, basis)).toBe(false);
    expect(bankFeedTurnedBad({ outcome: 'upstream', outcomeAt: at(1) }, { outcome: 'upstream', outcomeAt: at(5) }, basis)).toBe(false);
    expect(bankFeedTurnedBad({ outcome: 'upstream', outcomeAt: at(5) }, { outcome: 'rate_limited', outcomeAt: at(7) }, basis)).toBe(true);
    expect(bankFeedTurnedBad({ outcome: 'rate_limited', outcomeAt: at(7) }, { outcome: 'upstream', outcomeAt: at(8) }, basis)).toBe(false);
  });

  it('is told at once when a failure that heals turns into one that does not', () => {
    expect(bankFeedTurnedBad({ outcome: 'upstream', outcomeAt: at(1) }, { outcome: 'credentials', outcomeAt: at(2) }, basis)).toBe(true);
  });

  it('is told again after a good pull in between, which moves the basis to its own time', () => {
    const later = at(10);
    expect(bankFeedTurnedBad({ outcome: 'ok', outcomeAt: later }, { outcome: 'credentials', outcomeAt: new Date(later.getTime() + HOUR) }, later)).toBe(true);
    // And a rate limit right after that good pull is a blip again, not stopped.
    expect(bankFeedTurnedBad({ outcome: 'ok', outcomeAt: later }, { outcome: 'rate_limited', outcomeAt: new Date(later.getTime() + HOUR) }, later)).toBe(false);
  });
});
