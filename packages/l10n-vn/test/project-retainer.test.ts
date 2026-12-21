// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for pure decimal.js Retainer period window, carry-in rollover, and burn engine (Wave 29D Slice 1, Refs #9791).
import { describe, expect, it } from 'vitest';
import {
  addProjectCalendarDaysIso,
  aggregateProjectCashInflowBuckets,
  classifyMilestoneCashInflowConfidence,
  classifyRetainerMonthEndHealth,
  computeRetainerCarryInHours,
  computeRetainerCycleBurnSummary,
  diffProjectCalendarDaysIso,
  isMilestoneExcludedAsAlreadyInvoiced,
  projectUpcomingRetainerCycles,
  resolveBillingMonthWindow,
  resolveRetainerPeriodWindow,
} from '../src/project-retainer.ts';

describe('Wave 29D Slice 1: pure decimal.js retainer engine (#9791)', () => {
  describe('resolveRetainerPeriodWindow', () => {
    it('resolves monthly windows including leap-year February and December year rollover', () => {
      expect(resolveRetainerPeriodWindow('2028-02-15', 'monthly')).toEqual({
        cadence: 'monthly',
        periodKey: '2028-02',
        startOn: '2028-02-01',
        endOn: '2028-02-29',
        nextCycleOn: '2028-03-01',
        windowStartIso: '2028-02-01T00:00:00+07:00',
        windowEndExclusiveIso: '2028-03-01T00:00:00+07:00',
      });

      expect(resolveRetainerPeriodWindow('2027-02-10', 'monthly')).toEqual({
        cadence: 'monthly',
        periodKey: '2027-02',
        startOn: '2027-02-01',
        endOn: '2027-02-28',
        nextCycleOn: '2027-03-01',
        windowStartIso: '2027-02-01T00:00:00+07:00',
        windowEndExclusiveIso: '2027-03-01T00:00:00+07:00',
      });

      expect(resolveRetainerPeriodWindow('2026-12-31', 'monthly')).toEqual({
        cadence: 'monthly',
        periodKey: '2026-12',
        startOn: '2026-12-01',
        endOn: '2026-12-31',
        nextCycleOn: '2027-01-01',
        windowStartIso: '2026-12-01T00:00:00+07:00',
        windowEndExclusiveIso: '2027-01-01T00:00:00+07:00',
      });
    });

    it('resolves all four quarterly windows including Q4 year rollover', () => {
      expect(resolveRetainerPeriodWindow('2026-01-05', 'quarterly')).toMatchObject({
        cadence: 'quarterly',
        periodKey: '2026-Q1',
        startOn: '2026-01-01',
        endOn: '2026-03-31',
        nextCycleOn: '2026-04-01',
      });

      expect(resolveRetainerPeriodWindow('2026-06-30', 'quarterly')).toMatchObject({
        periodKey: '2026-Q2',
        startOn: '2026-04-01',
        endOn: '2026-06-30',
        nextCycleOn: '2026-07-01',
      });

      expect(resolveRetainerPeriodWindow('2026-08-19', 'quarterly')).toMatchObject({
        periodKey: '2026-Q3',
        startOn: '2026-07-01',
        endOn: '2026-09-30',
        nextCycleOn: '2026-10-01',
      });

      expect(resolveRetainerPeriodWindow('2026-11-12', 'quarterly')).toEqual({
        cadence: 'quarterly',
        periodKey: '2026-Q4',
        startOn: '2026-10-01',
        endOn: '2026-12-31',
        nextCycleOn: '2027-01-01',
        windowStartIso: '2026-10-01T00:00:00+07:00',
        windowEndExclusiveIso: '2027-01-01T00:00:00+07:00',
      });
    });

    it('rejects malformed or impossible calendar dates', () => {
      expect(() => resolveRetainerPeriodWindow('2026-02-29', 'monthly')).toThrow();
      expect(() => resolveRetainerPeriodWindow('2026-13-01', 'quarterly')).toThrow();
      expect(() => resolveRetainerPeriodWindow('not-a-date', 'monthly')).toThrow();
    });
  });

  describe('computeRetainerCarryInHours', () => {
    it('returns 0.00 when rolloverMode is none or previous cycle had overage', () => {
      expect(
        computeRetainerCarryInHours({
          rolloverMode: 'none',
          previousEffectiveCapHours: '40.00',
          previousUsedHours: '25.00',
          rolloverCapHours: '10.00',
        }),
      ).toBe('0.00');

      expect(
        computeRetainerCarryInHours({
          rolloverMode: 'carry_unused',
          previousEffectiveCapHours: '40.00',
          previousUsedHours: '45.50',
          rolloverCapHours: '10.00',
        }),
      ).toBe('0.00');
    });

    it('clamps unused hours to rolloverCapHours with exact decimal.js precision', () => {
      expect(
        computeRetainerCarryInHours({
          rolloverMode: 'carry_unused',
          previousEffectiveCapHours: '40.00',
          previousUsedHours: '25.33',
          rolloverCapHours: '10.00',
        }),
      ).toBe('10.00');

      expect(
        computeRetainerCarryInHours({
          rolloverMode: 'carry_unused',
          previousEffectiveCapHours: '40.00',
          previousUsedHours: '34.67',
          rolloverCapHours: '10.00',
        }),
      ).toBe('5.33');

      expect(
        computeRetainerCarryInHours({
          rolloverMode: 'carry_unused',
          previousEffectiveCapHours: '40.00',
          previousUsedHours: '22.25',
          rolloverCapHours: null,
        }),
      ).toBe('17.75');

      expect(
        computeRetainerCarryInHours({
          rolloverMode: 'carry_unused',
          previousEffectiveCapHours: '40.00',
          previousUsedHours: '10.00',
          rolloverCapHours: '0',
        }),
      ).toBe('0.00');
    });
  });

  describe('computeRetainerCycleBurnSummary', () => {
    it('computes exact burn thresholds (none, healthy, warning_80, over_100) including carry-in hours', () => {
      // No hours cap -> burnStatus 'none'
      const unset = computeRetainerCycleBurnSummary({
        hoursCap: null,
        billableMinutes: 120,
        nonBillableMinutes: 30,
      });
      expect(unset.burnStatus).toBe('none');
      expect(unset.effectiveCapHours).toBeNull();
      expect(unset.usedBillableHours).toBe('2.00');
      expect(unset.usedNonBillableHours).toBe('0.50');
      expect(unset.burnPct).toBeNull();

      // 40h cap + 10h carry-in = 50h effective cap; 39h used = 78.0% -> healthy
      const healthy = computeRetainerCycleBurnSummary({
        hoursCap: '40.00',
        carryInHours: '10.00',
        billableMinutes: 39 * 60,
        nonBillableMinutes: 90,
      });
      expect(healthy.effectiveCapHours).toBe('50.00');
      expect(healthy.remainingHours).toBe('11.00');
      expect(healthy.overageHours).toBe('0.00');
      expect(healthy.burnPct).toBe('78.0');
      expect(healthy.burnStatus).toBe('healthy');

      // Exactly 80.0% -> warning_80
      const warning = computeRetainerCycleBurnSummary({
        hoursCap: '40.00',
        carryInHours: '10.00',
        billableMinutes: 40 * 60,
      });
      expect(warning.burnPct).toBe('80.0');
      expect(warning.burnStatus).toBe('warning_80');
      expect(warning.remainingHours).toBe('10.00');
      expect(warning.overageHours).toBe('0.00');

      // Fractional minutes (100/3 hours = 33.33h) on 33.33h cap -> over_100 with exact decimal.js
      const over = computeRetainerCycleBurnSummary({
        hoursCap: '40.00',
        carryInHours: '5.00',
        billableMinutes: 46 * 60 + 20, // 46.3333...h -> 46.33h
      });
      expect(over.effectiveCapHours).toBe('45.00');
      expect(over.usedBillableHours).toBe('46.33');
      expect(over.remainingHours).toBe('-1.33');
      expect(over.overageHours).toBe('1.33');
      expect(over.burnPct).toBe('103.0');
      expect(over.burnStatus).toBe('over_100');

      // Sub-0.005h overage never produces negative zero '-0.00'
      const tinyOver = computeRetainerCycleBurnSummary({
        hoursCap: '40.03',
        billableMinutes: 2402, // 40.033333...h
      });
      expect(tinyOver.burnStatus).toBe('over_100');
      expect(tinyOver.remainingHours).toBe('0.00');
      expect(tinyOver.overageHours).toBe('0.00');
    });

    it('computes exact renewal countdown statuses (none, upcoming_30, urgent_7, expired)', () => {
      expect(
        computeRetainerCycleBurnSummary({
          hoursCap: '40',
          billableMinutes: 0,
          renewalOn: '2026-08-01',
          todayVn: '2026-06-01',
        }),
      ).toMatchObject({ daysUntilRenewal: 61, renewalStatus: 'none' });

      expect(
        computeRetainerCycleBurnSummary({
          hoursCap: '40',
          billableMinutes: 0,
          renewalOn: '2026-07-01',
          todayVn: '2026-06-01',
        }),
      ).toMatchObject({ daysUntilRenewal: 30, renewalStatus: 'upcoming_30' });

      expect(
        computeRetainerCycleBurnSummary({
          hoursCap: '40',
          billableMinutes: 0,
          renewalOn: '2026-06-08',
          todayVn: '2026-06-01',
        }),
      ).toMatchObject({ daysUntilRenewal: 7, renewalStatus: 'urgent_7' });

      expect(
        computeRetainerCycleBurnSummary({
          hoursCap: '40',
          billableMinutes: 0,
          renewalOn: '2026-06-01',
          todayVn: '2026-06-01',
        }),
      ).toMatchObject({ daysUntilRenewal: 0, renewalStatus: 'urgent_7' });

      expect(
        computeRetainerCycleBurnSummary({
          hoursCap: '40',
          billableMinutes: 0,
          renewalOn: '2026-05-31',
          todayVn: '2026-06-01',
        }),
      ).toMatchObject({ daysUntilRenewal: -1, renewalStatus: 'expired' });
    });
  });

  describe('Wave 35D Slice 1: resolveBillingMonthWindow (#10802)', () => {
    it('resolves leap-year February, December rollover, and exact decimal.js elapsed ratios', () => {
      // Mid-month leap-year February: 15 of 29 days
      expect(resolveBillingMonthWindow('2028-02', '2028-02-15')).toEqual({
        billingMonth: '2028-02',
        startOn: '2028-02-01',
        endOn: '2028-02-29',
        nextBillingMonth: '2028-03',
        nextMonthStartOn: '2028-03-01',
        windowStartIso: '2028-02-01T00:00:00+07:00',
        windowEndExclusiveIso: '2028-03-01T00:00:00+07:00',
        totalDays: 29,
        elapsedDays: 15,
        elapsedRatio: '0.5172',
        elapsedPct: '51.7',
      });

      // Past month -> 100% elapsed
      expect(resolveBillingMonthWindow('2026-12', '2027-01-05')).toEqual({
        billingMonth: '2026-12',
        startOn: '2026-12-01',
        endOn: '2026-12-31',
        nextBillingMonth: '2027-01',
        nextMonthStartOn: '2027-01-01',
        windowStartIso: '2026-12-01T00:00:00+07:00',
        windowEndExclusiveIso: '2027-01-01T00:00:00+07:00',
        totalDays: 31,
        elapsedDays: 31,
        elapsedRatio: '1.0000',
        elapsedPct: '100.0',
      });

      // Future month -> 0% elapsed
      expect(resolveBillingMonthWindow('2026-08', '2026-07-31')).toMatchObject({
        startOn: '2026-08-01',
        endOn: '2026-08-31',
        nextBillingMonth: '2026-09',
        totalDays: 31,
        elapsedDays: 0,
        elapsedRatio: '0.0000',
        elapsedPct: '0.0',
      });

      // Omitted todayVn defaults deterministically to full month elapsed
      expect(resolveBillingMonthWindow('2026-06')).toMatchObject({
        startOn: '2026-06-01',
        endOn: '2026-06-30',
        nextBillingMonth: '2026-07',
        totalDays: 30,
        elapsedDays: 30,
        elapsedRatio: '1.0000',
        elapsedPct: '100.0',
      });
    });

    it('rejects malformed billing months', () => {
      expect(() => resolveBillingMonthWindow('2026-00')).toThrow();
      expect(() => resolveBillingMonthWindow('2026-13')).toThrow();
      expect(() => resolveBillingMonthWindow('2026-06-01')).toThrow();
      expect(() => resolveBillingMonthWindow('invalid')).toThrow();
    });
  });

  describe('Wave 35D Slice 1: classifyRetainerMonthEndHealth (#10802)', () => {
    it('classifies unmaterialized while still projecting unused, overage, and carry-out hours', () => {
      expect(
        classifyRetainerMonthEndHealth({
          milestoneMaterialized: false,
          hoursCap: '40.00',
          carryInHours: '5.00',
          usedBillableHours: '20.00',
          rolloverMode: 'carry_unused',
          rolloverCapHours: '10.00',
          elapsedMonthRatio: '0.8000',
        }),
      ).toEqual({
        healthStatus: 'unmaterialized',
        effectiveCapHours: '45.00',
        burnPct: '44.4',
        unusedHours: '25.00',
        overageHours: '0.00',
        projectedCarryOutHours: '10.00',
      });
    });

    it('classifies over_serviced on burn > 100% or negative margin, and near_cap at 80%-100% inclusive', () => {
      // Exactly 100.0% burn with positive margin -> near_cap
      expect(
        classifyRetainerMonthEndHealth({
          milestoneMaterialized: true,
          hoursCap: '40.00',
          usedBillableHours: '40.00',
          rolloverMode: 'carry_unused',
          rolloverCapHours: '10.00',
          elapsedMonthRatio: '1.0000',
          netMarginAmount: '5000000.0000',
        }),
      ).toEqual({
        healthStatus: 'near_cap',
        effectiveCapHours: '40.00',
        burnPct: '100.0',
        unusedHours: '0.00',
        overageHours: '0.00',
        projectedCarryOutHours: '0.00',
      });

      // Exactly 80.0% burn -> near_cap
      expect(
        classifyRetainerMonthEndHealth({
          milestoneMaterialized: true,
          hoursCap: '50.00',
          usedBillableHours: '40.00',
          rolloverMode: 'none',
          elapsedMonthRatio: '0.8000',
        }),
      ).toEqual({
        healthStatus: 'near_cap',
        effectiveCapHours: '50.00',
        burnPct: '80.0',
        unusedHours: '10.00',
        overageHours: '0.00',
        projectedCarryOutHours: '0.00',
      });

      // 100.5% burn -> over_serviced
      expect(
        classifyRetainerMonthEndHealth({
          milestoneMaterialized: true,
          hoursCap: '40.00',
          usedBillableHours: '40.20',
          rolloverMode: 'carry_unused',
          rolloverCapHours: '10.00',
          elapsedMonthRatio: '0.9000',
        }),
      ).toEqual({
        healthStatus: 'over_serviced',
        effectiveCapHours: '40.00',
        burnPct: '100.5',
        unusedHours: '0.00',
        overageHours: '0.20',
        projectedCarryOutHours: '0.00',
      });

      // Low burn (50%) but negative margin -> over_serviced
      expect(
        classifyRetainerMonthEndHealth({
          milestoneMaterialized: true,
          hoursCap: '40.00',
          usedBillableHours: '20.00',
          rolloverMode: 'carry_unused',
          rolloverCapHours: null,
          elapsedMonthRatio: '0.5000',
          netMarginAmount: '-150000.0000',
        }),
      ).toEqual({
        healthStatus: 'over_serviced',
        effectiveCapHours: '40.00',
        burnPct: '50.0',
        unusedHours: '20.00',
        overageHours: '0.00',
        projectedCarryOutHours: '20.00',
      });
    });

    it('classifies under_utilized_churn_risk only when elapsed >= 60% and burn < 40%', () => {
      // Elapsed 60%, burn 39.9% -> under_utilized_churn_risk
      expect(
        classifyRetainerMonthEndHealth({
          milestoneMaterialized: true,
          hoursCap: '100.00',
          usedBillableHours: '39.90',
          rolloverMode: 'carry_unused',
          rolloverCapHours: '15.00',
          elapsedMonthRatio: '0.6000',
        }),
      ).toEqual({
        healthStatus: 'under_utilized_churn_risk',
        effectiveCapHours: '100.00',
        burnPct: '39.9',
        unusedHours: '60.10',
        overageHours: '0.00',
        projectedCarryOutHours: '15.00',
      });

      // Elapsed 60%, burn exactly 40.0% -> healthy
      expect(
        classifyRetainerMonthEndHealth({
          milestoneMaterialized: true,
          hoursCap: '100.00',
          usedBillableHours: '40.00',
          rolloverMode: 'none',
          elapsedMonthRatio: '0.6000',
        }),
      ).toMatchObject({
        healthStatus: 'healthy',
        burnPct: '40.0',
        unusedHours: '60.00',
        projectedCarryOutHours: '0.00',
      });

      // Elapsed 59.9%, burn 10.0% -> healthy (early in month)
      expect(
        classifyRetainerMonthEndHealth({
          milestoneMaterialized: true,
          hoursCap: '100.00',
          usedBillableHours: '10.00',
          rolloverMode: 'none',
          elapsedMonthRatio: '0.5999',
        }),
      ).toMatchObject({
        healthStatus: 'healthy',
        burnPct: '10.0',
      });
    });
  });

  describe('Wave 35D Slice 2: 30/60/90-day cash inflow projection and bucket helpers (#10863)', () => {
    it('excludes milestones already invoiced, collected, linked to financeDraftId, or with billedAmount > 0', () => {
      expect(isMilestoneExcludedAsAlreadyInvoiced({ billingStatus: 'invoiced', financeDraftId: null, billedAmount: null })).toBe(true);
      expect(isMilestoneExcludedAsAlreadyInvoiced({ billingStatus: 'partially_collected', financeDraftId: null, billedAmount: null })).toBe(true);
      expect(isMilestoneExcludedAsAlreadyInvoiced({ billingStatus: 'collected', financeDraftId: null, billedAmount: null })).toBe(true);
      expect(isMilestoneExcludedAsAlreadyInvoiced({ billingStatus: 'accepted', financeDraftId: '0195a1b2-c3d4-7000-8000-000000000101', billedAmount: null })).toBe(true);
      expect(isMilestoneExcludedAsAlreadyInvoiced({ billingStatus: 'accepted', financeDraftId: null, billedAmount: '1000.0000' })).toBe(true);
      expect(isMilestoneExcludedAsAlreadyInvoiced({ billingStatus: 'accepted', financeDraftId: null, billedAmount: '0.0000' })).toBe(false);
      expect(isMilestoneExcludedAsAlreadyInvoiced({ billingStatus: 'invoice_proposed', financeDraftId: null, billedAmount: null })).toBe(false);
      expect(isMilestoneExcludedAsAlreadyInvoiced({ billingStatus: 'none', financeDraftId: null, billedAmount: null })).toBe(false);
    });

    it('classifies unbilled milestone confidence tiers accurately', () => {
      expect(classifyMilestoneCashInflowConfidence('accepted')).toEqual({
        confidence: 'high',
        sourceKind: 'accepted_unbilled',
      });
      expect(classifyMilestoneCashInflowConfidence('invoice_proposed')).toEqual({
        confidence: 'high',
        sourceKind: 'invoice_proposed',
      });
      expect(classifyMilestoneCashInflowConfidence('ready_for_acceptance', { hasPendingInvoiceProposal: true })).toEqual({
        confidence: 'high',
        sourceKind: 'invoice_proposed',
      });
      expect(classifyMilestoneCashInflowConfidence('ready_for_acceptance')).toEqual({
        confidence: 'medium',
        sourceKind: 'ready_for_acceptance',
      });
      expect(classifyMilestoneCashInflowConfidence('acceptance_sent')).toEqual({
        confidence: 'medium',
        sourceKind: 'acceptance_sent',
      });
      expect(classifyMilestoneCashInflowConfidence('none')).toEqual({
        confidence: 'medium',
        sourceKind: 'scheduled_milestone',
      });
    });

    it('projects monthly and quarterly retainer cycles, deduplicates existing periodKeys and overlapping windows, and respects renewalOn', () => {
      expect(addProjectCalendarDaysIso('2026-12-15', 90)).toBe('2027-03-15');
      expect(diffProjectCalendarDaysIso('2026-12-15', '2026-12-31')).toBe(16);

      // Monthly across 90 days from 2026-12-15 -> 2026-12 (materialized by key), 2027-01 (projected), 2027-02 (overlapped by range), 2027-03 (endOn 2027-03-31 > 2027-03-15)
      const projected = projectUpcomingRetainerCycles({
        asOf: '2026-12-15',
        horizonDays: 90,
        cadence: 'monthly',
        feeAmount: '25000000.0000',
        existingCycles: [
          { periodKey: '2026-12', startOn: '2026-12-01', endOn: '2026-12-31' },
          { periodKey: 'custom-feb', startOn: '2027-02-01', endOn: '2027-02-28' },
        ],
      });
      expect(projected).toEqual([
        {
          periodKey: '2027-01',
          startOn: '2027-01-01',
          endOn: '2027-01-31',
          expectedDate: '2027-01-31',
          amount: '25000000',
        },
      ]);

      // Respects renewalOn: cycle starting after renewalOn is never projected
      const capped = projectUpcomingRetainerCycles({
        asOf: '2026-12-15',
        horizonDays: 90,
        cadence: 'monthly',
        feeAmount: '10000000',
        renewalOn: '2027-01-15',
      });
      expect(capped.map((c) => c.periodKey)).toEqual(['2026-12', '2027-01']);

      // Mid-cycle expired renewalOn (< asOf) projects zero cycles
      expect(
        projectUpcomingRetainerCycles({
          asOf: '2026-12-15',
          horizonDays: 90,
          cadence: 'monthly',
          feeAmount: '10000000',
          renewalOn: '2026-12-05',
        }),
      ).toEqual([]);

      // Quarterly cadence
      const quarterly = projectUpcomingRetainerCycles({
        asOf: '2027-01-01',
        horizonDays: 90,
        cadence: 'quarterly',
        feeAmount: '1500.5000',
      });
      expect(quarterly).toEqual([
        {
          periodKey: '2027-Q1',
          startOn: '2027-01-01',
          endOn: '2027-03-31',
          expectedDate: '2027-03-31',
          amount: '1500.5',
        },
      ]);
    });

    it('aggregates 30/60/90-day buckets per currency using exact decimal.js arithmetic without mixing currencies', () => {
      const buckets = aggregateProjectCashInflowBuckets({
        asOf: '2026-12-01',
        items: [
          { id: '1', expectedDate: '2026-12-10', amount: '10000000', currency: 'VND', confidence: 'high' },
          { id: '2', expectedDate: '2026-12-31', amount: '5000000', currency: 'VND', confidence: 'medium' },
          { id: '3', expectedDate: '2027-01-15', amount: '20000000', currency: 'VND', confidence: 'projected' },
          { id: '4', expectedDate: '2027-02-20', amount: '15000000', currency: 'VND', confidence: 'high' },
          // Beyond 90 days (day 91) and before day 0 ignored
          { id: '5', expectedDate: '2027-03-02', amount: '99999999', currency: 'VND', confidence: 'high' },
          { id: '6', expectedDate: '2026-11-30', amount: '88888888', currency: 'VND', confidence: 'high' },
          // Foreign currency exact decimal addition (0.1 + 0.2 === 0.3)
          { id: '7', expectedDate: '2026-12-05', amount: '100.1', currency: 'USD', confidence: 'high' },
          { id: '8', expectedDate: '2027-01-20', amount: '200.2', currency: 'USD', confidence: 'projected' },
        ],
      });

      expect(buckets).toEqual([
        {
          currency: 'VND',
          d30: { total: '15000000', high: '10000000', medium: '5000000', projected: '0', itemCount: 2 },
          d60: { total: '35000000', high: '10000000', medium: '5000000', projected: '20000000', itemCount: 3 },
          d90: { total: '50000000', high: '25000000', medium: '5000000', projected: '20000000', itemCount: 4 },
        },
        {
          currency: 'USD',
          d30: { total: '100.1', high: '100.1', medium: '0', projected: '0', itemCount: 1 },
          d60: { total: '300.3', high: '100.1', medium: '0', projected: '200.2', itemCount: 2 },
          d90: { total: '300.3', high: '100.1', medium: '0', projected: '200.2', itemCount: 2 },
        },
      ]);
    });
  });
});
