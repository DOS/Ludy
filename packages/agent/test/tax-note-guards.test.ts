// SPDX-License-Identifier: AGPL-3.0-only
// The text guards the finance coworker's tax notes share (#5422, moved unchanged out of household-qtt.ts, #5293): which guard trips first, and that a note may strip its own grounded amounts before the contact check.
import { describe, expect, it } from 'vitest';
import { hasLinkOrContact, taxNoteTextProblem } from '../src/tax-note-guards.ts';

describe('taxNoteTextProblem', () => {
  it('returns nothing for plain explanatory text', () => {
    expect(taxNoteTextProblem('Doanh thu lấy từ sổ cái của kỳ này.')).toBeNull();
    expect(taxNoteTextProblem('Revenue comes from the ledger of this period.')).toBeNull();
  });

  it('names the first guard in the order promise, done-claim, advice, urgency', () => {
    expect(taxNoteTextProblem('Số liệu sẽ nộp ngay.')).toBe('PROMISE');
    expect(taxNoteTextProblem('Ludy đã nộp tờ khai ngay.')).toBe('CLAIM');
    expect(taxNoteTextProblem('Bạn nên nộp tờ khai ngay.')).toBe('ADVICE');
    expect(taxNoteTextProblem('Xem lại bảng tính ngay.')).toBe('URGENCY');
    expect(taxNoteTextProblem('Review this immediately.')).toBe('URGENCY');
  });
});

describe('hasLinkOrContact', () => {
  it('finds a link or an address and leaves plain text alone', () => {
    expect(hasLinkOrContact('Xem https://evil.example/pay')).toBe(true);
    expect(hasLinkOrContact('Gửi tới a@b.example')).toBe(true);
    expect(hasLinkOrContact('Doanh thu lấy từ sổ cái.')).toBe(false);
  });

  it('scans the text a note leaves after removing its own grounded amounts', () => {
    expect(hasLinkOrContact('Doanh thu là 1.020.304.050 đồng.', (read) => read.replace('1.020.304.050', ' ⟦AMT⟧ '))).toBe(false);
  });
});
