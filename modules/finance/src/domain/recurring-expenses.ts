// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain helpers for recurring fixed-expense voucher templates and per-month draft generation (Wave 65b; Refs #7892,
// plan docs/plan/expense-budgets-and-recurring-vouchers.md). Zero DB or network calls.
import type { RecurringExpenseGenerationStatus } from '@ludy/kernel-contract';

/** Number of calendar days in a YYYY-MM month (handles Gregorian leap years). */
export function daysInMonth(periodYm: string): number {
  const year = Number(periodYm.slice(0, 4));
  const month = Number(periodYm.slice(5, 7));
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
    throw new RangeError(`Invalid YYYY-MM period: ${periodYm}`);
  }
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Clamps a template's day_of_month (1..31) to the last calendar day of `periodYm`
 * without drifting across months (e.g., day 31 -> 2026-02-28 in Feb, 2026-03-31 in Mar).
 */
export function clampDayToMonth(periodYm: string, dayOfMonth: number): string {
  const maxDay = daysInMonth(periodYm);
  const clamped = Math.max(1, Math.min(Math.trunc(dayOfMonth), maxDay));
  return `${periodYm}-${String(clamped).padStart(2, '0')}`;
}

/** Proposal statuses that hold an active or posted draft for the period and block regeneration. */
export const RECURRING_EXPENSE_BLOCKING_PROPOSAL_STATUSES = ['pending', 'approved', 'executed'] as const;

/** Proposal statuses that count as posted/completed for the period. */
export const RECURRING_EXPENSE_COMPLETED_PROPOSAL_STATUSES = ['executed'] as const;

/** Returns true when a linked proposal blocks regenerating a draft for the same template and period. */
export function isBlockingProposalStatus(proposalStatus: string | null | undefined): boolean {
  return proposalStatus === 'pending' || proposalStatus === 'approved' || proposalStatus === 'executed';
}

/** Returns true when a linked proposal has been executed/posted for the period. */
export function isCompletedProposalStatus(proposalStatus: string | null | undefined): boolean {
  return proposalStatus === 'executed';
}

/** Maps a linked proposal's status (or absence of one) to the template's monthly generation status. */
export function mapProposalStatusToGenerationStatus(proposalStatus: string | null | undefined): RecurringExpenseGenerationStatus {
  if (!proposalStatus) return 'not_generated';
  if (proposalStatus === 'pending') return 'pending_approval';
  if (proposalStatus === 'approved' || proposalStatus === 'executed') return 'approved';
  return 'rejected';
}

/** Builds a concise cash/bank voucher description from a template label and period (capped to 300 chars). */
export function buildRecurringVoucherDescription(label: string, periodYm: string): string {
  const trimmed = label.trim();
  const suffix = ` (${periodYm})`;
  const maxBase = 300 - suffix.length;
  const base = trimmed.length > maxBase ? trimmed.slice(0, maxBase).trimEnd() : trimmed;
  return `${base}${suffix}`;
}
