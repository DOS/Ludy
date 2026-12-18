// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for decimal.js per-currency milestone cash-loop billing summary (Wave 28A Slice 1, #9732, Refs #9731).
import { describe, expect, it } from 'vitest';
import { computeProjectMilestoneBillingSummary } from '../src/index.ts';

describe('computeProjectMilestoneBillingSummary (decimal.js per-currency math)', () => {
  it('returns an empty summary when no active billable milestones exist', () => {
    const summary = computeProjectMilestoneBillingSummary(
      [
        { status: 'open', billableAmount: null, billingCurrency: 'VND', billingStatus: 'none' },
        { status: 'completed', billableAmount: undefined, billingCurrency: 'USD', billingStatus: 'none' },
        { status: 'archived', billableAmount: '50000000', billingCurrency: 'VND', billingStatus: 'invoiced' },
      ],
      { todayIso: '2026-12-18' },
    );

    expect(summary).toEqual({
      hasBillableMilestones: false,
      totalBillableMilestones: 0,
      overdueCount: 0,
      readyForAcceptanceCount: 0,
      currencies: [],
    });
  });

  it('computes exact decimal.js totals without float drift and never mixes VND, USD, and EUR', () => {
    const summary = computeProjectMilestoneBillingSummary(
      [
        // VND #1: ready for acceptance, overdue
        {
          status: 'completed',
          billableAmount: '25000000.1000',
          billingCurrency: 'VND',
          billingStatus: 'ready_for_acceptance',
          billingDueOn: '2026-12-10',
        },
        // VND #2: acceptance_sent, not yet overdue (due today)
        {
          status: 'completed',
          billableAmount: '15000000.2000',
          billingCurrency: 'VND',
          billingStatus: 'acceptance_sent',
          billingDueOn: '2026-12-18',
        },
        // VND #3: accepted (unbilled)
        {
          status: 'completed',
          billableAmount: '10000000.0000',
          billingCurrency: 'VND',
          billingStatus: 'accepted',
          billingDueOn: '2026-12-25',
        },
        // VND #4: partially collected, overdue
        {
          status: 'completed',
          billableAmount: '30000000.0000',
          billingCurrency: 'VND',
          billingStatus: 'partially_collected',
          billingDueOn: '2026-12-01',
          billedAmount: '30000000.0000',
          collectedAmount: '10000000.0500',
        },
        // VND #5: fully collected, past due date must NOT count as overdue
        {
          status: 'completed',
          billableAmount: '20000000.0000',
          billingCurrency: 'VND',
          billingStatus: 'collected',
          billingDueOn: '2026-11-15',
          billedAmount: '20000000.0000',
          collectedAmount: '20000000.0000',
        },
        // USD #1: invoiced, tests 0.1 + 0.2 precision
        {
          status: 'completed',
          billableAmount: '1000.1',
          billingCurrency: 'USD',
          billingStatus: 'invoiced',
          billingDueOn: '2026-12-05',
          billedAmount: '1000.1',
          collectedAmount: '0',
        },
        // USD #2: invoice_proposed
        {
          status: 'completed',
          billableAmount: '500.2',
          billingCurrency: 'USD',
          billingStatus: 'invoice_proposed',
          billingDueOn: '2026-12-30',
        },
        // EUR #1: collected with default billed/collected fallback
        {
          status: 'completed',
          billableAmount: '2500.5555',
          billingCurrency: 'EUR',
          billingStatus: 'collected',
        },
      ],
      { todayIso: '2026-12-18' },
    );

    expect(summary.hasBillableMilestones).toBe(true);
    expect(summary.totalBillableMilestones).toBe(8);
    expect(summary.overdueCount).toBe(3); // VND #1, VND #4, USD #1
    expect(summary.readyForAcceptanceCount).toBe(1); // VND #1
    expect(summary.currencies.map((c) => c.currency)).toEqual(['VND', 'USD', 'EUR']);

    const vnd = summary.currencies[0]!;
    expect(vnd).toEqual({
      currency: 'VND',
      milestoneCount: 5,
      plannedBillableAmount: '100000000.3000',
      pendingAcceptanceAmount: '40000000.3000',
      acceptedUnbilledAmount: '10000000.0000',
      billedAmount: '50000000.0000',
      collectedAmount: '30000000.0500',
      cashGapAmount: '19999999.9500',
      collectionPct: '30.0',
      overdueCount: 2,
      readyForAcceptanceCount: 1,
    });

    const usd = summary.currencies[1]!;
    expect(usd).toEqual({
      currency: 'USD',
      milestoneCount: 2,
      plannedBillableAmount: '1500.3000',
      pendingAcceptanceAmount: '0.0000',
      acceptedUnbilledAmount: '500.2000',
      billedAmount: '1000.1000',
      collectedAmount: '0.0000',
      cashGapAmount: '1000.1000',
      collectionPct: '0.0',
      overdueCount: 1,
      readyForAcceptanceCount: 0,
    });

    const eur = summary.currencies[2]!;
    expect(eur).toEqual({
      currency: 'EUR',
      milestoneCount: 1,
      plannedBillableAmount: '2500.5555',
      pendingAcceptanceAmount: '0.0000',
      acceptedUnbilledAmount: '0.0000',
      billedAmount: '2500.5555',
      collectedAmount: '2500.5555',
      cashGapAmount: '0.0000',
      collectionPct: '100.0',
      overdueCount: 0,
      readyForAcceptanceCount: 0,
    });
  });

  it('handles 16-digit VND arithmetic and clamps cashGapAmount at zero when collected meets billed', () => {
    const summary = computeProjectMilestoneBillingSummary(
      [
        {
          status: 'open',
          billableAmount: '999999999999.1234',
          billingCurrency: 'VND',
          billingStatus: 'invoiced',
          billedAmount: '999999999999.1234',
          collectedAmount: '999999999999.1234',
        },
        {
          status: 'open',
          billableAmount: '0.8766',
          billingCurrency: 'VND',
          billingStatus: 'none',
        },
      ],
      { todayIso: '2026-12-18' },
    );

    expect(summary.currencies).toHaveLength(1);
    const vnd = summary.currencies[0]!;
    expect(vnd.plannedBillableAmount).toBe('1000000000000.0000');
    expect(vnd.billedAmount).toBe('999999999999.1234');
    expect(vnd.collectedAmount).toBe('999999999999.1234');
    expect(vnd.cashGapAmount).toBe('0.0000');
    expect(vnd.collectionPct).toBe('100.0');
  });
});
