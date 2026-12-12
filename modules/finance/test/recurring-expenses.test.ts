// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for pure recurring fixed-expense domain helpers (Wave 65b; Refs #7892).
import { describe, expect, it } from 'vitest';
import {
  buildRecurringVoucherDescription,
  clampDayToMonth,
  daysInMonth,
  mapProposalStatusToGenerationStatus,
  RECURRING_EXPENSE_BLOCKING_PROPOSAL_STATUSES,
  RECURRING_EXPENSE_COMPLETED_PROPOSAL_STATUSES,
  RECURRING_EXPENSE_PENDING_PROPOSAL_STATUSES,
} from '../src/domain/recurring-expenses.ts';

describe('recurring fixed-expense domain helpers', () => {
  it('computes calendar days in month including leap years', () => {
    expect(daysInMonth('2026-02')).toBe(28);
    expect(daysInMonth('2028-02')).toBe(29);
    expect(daysInMonth('2026-04')).toBe(30);
    expect(daysInMonth('2026-03')).toBe(31);
  });

  it('clamps day_of_month to the month end without drifting across months', () => {
    expect(clampDayToMonth('2026-01', 31)).toBe('2026-01-31');
    expect(clampDayToMonth('2026-02', 31)).toBe('2026-02-28');
    expect(clampDayToMonth('2028-02', 31)).toBe('2028-02-29');
    expect(clampDayToMonth('2026-03', 31)).toBe('2026-03-31');
    expect(clampDayToMonth('2026-04', 31)).toBe('2026-04-30');
    expect(clampDayToMonth('2026-05', 5)).toBe('2026-05-05');
  });

  it('maps proposal statuses to monthly generation statuses deterministically', () => {
    expect(mapProposalStatusToGenerationStatus(null)).toBe('not_generated');
    expect(mapProposalStatusToGenerationStatus(undefined)).toBe('not_generated');
    expect(mapProposalStatusToGenerationStatus('pending')).toBe('pending_approval');
    expect(mapProposalStatusToGenerationStatus('approved')).toBe('approved');
    expect(mapProposalStatusToGenerationStatus('executed')).toBe('approved');
    expect(mapProposalStatusToGenerationStatus('rejected')).toBe('rejected');
    expect(mapProposalStatusToGenerationStatus('failed')).toBe('rejected');
    expect(mapProposalStatusToGenerationStatus('expired')).toBe('rejected');
  });

  it('defines blocking, pending, and completed proposal status sets consistently', () => {
    const blocking = new Set<string>(RECURRING_EXPENSE_BLOCKING_PROPOSAL_STATUSES);
    expect(blocking.has('pending')).toBe(true);
    expect(blocking.has('approved')).toBe(true);
    expect(blocking.has('executed')).toBe(true);
    expect(blocking.has('rejected')).toBe(false);
    expect(blocking.has('failed')).toBe(false);
    expect(blocking.has('expired')).toBe(false);

    const pending = new Set<string>(RECURRING_EXPENSE_PENDING_PROPOSAL_STATUSES);
    expect(pending.has('pending')).toBe(true);
    expect(pending.has('approved')).toBe(true);
    expect(pending.has('executed')).toBe(false);
    expect(pending.has('rejected')).toBe(false);

    const completed = new Set<string>(RECURRING_EXPENSE_COMPLETED_PROPOSAL_STATUSES);
    expect(completed.has('executed')).toBe(true);
    expect(completed.has('pending')).toBe(false);
    expect(completed.has('approved')).toBe(false);
    expect(completed.has('rejected')).toBe(false);
    expect(completed.has('failed')).toBe(false);
    expect(completed.has('expired')).toBe(false);
  });

  it('builds a concise voucher description capped at 300 characters', () => {
    expect(buildRecurringVoucherDescription('  Thuê văn phòng Q1  ', '2026-10')).toBe('Thuê văn phòng Q1 (2026-10)');
    const longLabel = 'A'.repeat(350);
    const desc = buildRecurringVoucherDescription(longLabel, '2026-10');
    expect(desc.length).toBeLessThanOrEqual(300);
    expect(desc.endsWith(' (2026-10)')).toBe(true);
  });
});
