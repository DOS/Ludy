// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { detectVyMention, extractVyPrompt } from '../src/vy-mention.ts';

describe('Messenger @Vy mention detection (DESIGN.md 1.1)', () => {
  it('detects @Vy mentions at start, middle, and with punctuation', () => {
    expect(detectVyMention('@Vy summarize this invoice')).toBe(true);
    expect(detectVyMention('Hey @vy, please check the deadline!')).toBe(true);
    expect(detectVyMention('(@Vy) can we approve this?')).toBe(true);
    expect(detectVyMention('Ask @VY?')).toBe(true);
  });

  it('does not trigger on email addresses, substrings, or non-Vy coworkers', () => {
    expect(detectVyMention('Send to billing@vy.example.com please')).toBe(false);
    expect(detectVyMention('Check @vy_test or @vynil')).toBe(false);
    expect(detectVyMention('@Ly post this voucher')).toBe(false);
    expect(detectVyMention('@Uy write a post')).toBe(false);
    expect(detectVyMention('@Dy follow up on deal')).toBe(false);
    expect(detectVyMention('@My run payroll')).toBe(false);
    expect(detectVyMention('@Ty draft contract')).toBe(false);
  });

  it('extracts clean prompt text after removing @Vy mention', () => {
    expect(extractVyPrompt('@Vy summarize the overdue invoices')).toBe('summarize the overdue invoices');
    expect(extractVyPrompt('Hey @vy check this')).toBe('Hey check this');
    expect(extractVyPrompt('@Vy')).toBe('@Vy');
  });
});
