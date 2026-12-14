// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Stage 27 S27-1 Offboarding Settlement Hub helpers (#8650).
import { describe, expect, it } from 'vitest';
import {
  aggregateOffboardingHubTotals,
  classifyCert03Readiness,
  classifyD02DecreaseReadiness,
  computeTotalNetPayable,
  deriveOffboardingBlockers,
  nextMonth,
} from '../src/offboarding-hub.ts';
import { computeOffboardingSettlementFromData, safeParsePayrollInputs } from '../src/stage8d.ts';
import type { HrOffboardingHubEmployeeRow } from '@ludy/kernel-contract';

describe('HR Stage 27 S27-1 offboarding settlement hub helpers (#8650)', () => {
  it('advances calendar months cleanly across year boundaries', () => {
    expect(nextMonth('2026-03')).toBe('2026-04');
    expect(nextMonth('2026-12')).toBe('2027-01');
  });

  it('classifies 03/TNCN and D02-LT decrease readiness deterministically', () => {
    expect(
      classifyCert03Readiness({ certificate03Issued: true, hasTaxCode: false, hasNationalId: false }),
    ).toBe('issued');
    expect(
      classifyCert03Readiness({ certificate03Issued: false, hasTaxCode: true, hasNationalId: false }),
    ).toBe('eligible');
    expect(
      classifyCert03Readiness({ certificate03Issued: false, hasTaxCode: false, hasNationalId: true }),
    ).toBe('eligible');
    expect(
      classifyCert03Readiness({ certificate03Issued: false, hasTaxCode: false, hasNationalId: false }),
    ).toBe('missing_tax_code');

    expect(
      classifyD02DecreaseReadiness({
        hasInsuranceNumber: false,
        employeeStatus: 'active',
        endedOn: '2026-03-20',
        month: '2026-03',
        d02DecreaseListed: false,
        c12Confirmed: false,
      }),
    ).toBe('needs_insurance_no');
    expect(
      classifyD02DecreaseReadiness({
        hasInsuranceNumber: true,
        employeeStatus: 'ended',
        endedOn: '2026-03-20',
        month: '2026-03',
        d02DecreaseListed: true,
        c12Confirmed: false,
      }),
    ).toBe('ready');
    expect(
      classifyD02DecreaseReadiness({
        hasInsuranceNumber: true,
        employeeStatus: 'ended',
        endedOn: '2026-03-20',
        month: '2026-03',
        d02DecreaseListed: true,
        c12Confirmed: true,
      }),
    ).toBe('reported');
    expect(
      classifyD02DecreaseReadiness({
        hasInsuranceNumber: true,
        employeeStatus: 'ended',
        endedOn: '2026-02-28',
        month: '2026-03',
        d02DecreaseListed: false,
        c12Confirmed: false,
      }),
    ).toBe('ready');
  });

  it('computes decimal.js total net payable without double-counting synced leave or severance', () => {
    expect(
      computeTotalNetPayable({
        estimatedFinalPayNet: '15000000',
        leavePayoutEstimate: '2000000',
        severanceEstimate: '5000000',
        openAdvanceClawbackTotal: '1500000',
        syncedLeaveAmount: '0',
        syncedSeveranceAmount: '0',
      }),
    ).toBe('20500000');

    // Already synced into finalPayNet: only subtract open advances
    expect(
      computeTotalNetPayable({
        estimatedFinalPayNet: '21800000',
        leavePayoutEstimate: '2000000',
        severanceEstimate: '5000000',
        openAdvanceClawbackTotal: '1500000',
        syncedLeaveAmount: '2000000',
        syncedSeveranceAmount: '5000000',
      }),
    ).toBe('20300000');

    // Draft line already deducted syncedAdvanceAmount: only subtract remaining unsynced clawback
    expect(
      computeTotalNetPayable({
        estimatedFinalPayNet: '20300000',
        leavePayoutEstimate: '2000000',
        severanceEstimate: '5000000',
        openAdvanceClawbackTotal: '1500000',
        syncedLeaveAmount: '2000000',
        syncedSeveranceAmount: '5000000',
        syncedAdvanceAmount: '1000000',
      }),
    ).toBe('19800000');

    // Approved/frozen line with advanceFromRequests=true already deducted syncedAdvanceAmount: clamps unsynced clawback at 0 (no double-subtraction)
    expect(
      computeTotalNetPayable({
        estimatedFinalPayNet: '19800000',
        leavePayoutEstimate: '2000000',
        severanceEstimate: '5000000',
        openAdvanceClawbackTotal: '1500000',
        syncedLeaveAmount: '2000000',
        syncedSeveranceAmount: '5000000',
        syncedAdvanceAmount: '1500000',
      }),
    ).toBe('19800000');
  });

  it('derives deterministic blocker codes and aggregates hub totals', () => {
    const blockers = deriveOffboardingBlockers({
      unreturnedAssetsCount: 1,
      pendingTasksCount: 2,
      pendingLeaveRequestsCount: 0,
      pendingAttendanceCorrectionsCount: 1,
      unconfirmedTimesheetsCount: 0,
      openSalaryAdvancesCount: 1,
      cert03Readiness: 'missing_tax_code',
      d02DecreaseReadiness: 'needs_insurance_no',
      leavePayoutEstimate: '1200000',
      severanceEstimate: '0',
      settlementSynced: false,
    });
    expect(blockers).toEqual([
      'unreturned_assets',
      'pending_tasks',
      'pending_attendance_corrections',
      'open_salary_advances',
      'missing_tax_code',
      'missing_insurance_no',
      'settlement_not_synced',
    ]);

    const rows: HrOffboardingHubEmployeeRow[] = [
      {
        employeeId: '00000000-0000-7000-8000-000000000001',
        displayName: 'Nguyễn Văn A',
        jobTitle: 'Kế toán',
        departmentName: 'Tài chính',
        employeeStatus: 'active',
        endedOn: '2026-03-25',
        asOfDate: '2026-03-25',
        inTargetMonth: true,
        estimatedFinalPayNet: '15000000',
        unusedLeaveDays: '2',
        leavePayoutEstimate: '1200000',
        openAdvanceClawbackTotal: '500000',
        severanceEstimate: '0',
        totalNetPayable: '15700000',
        payrollRunId: null,
        payrollRunStatus: null,
        payrollLineId: null,
        settlementSynced: false,
        unreturnedAssetsCount: 1,
        pendingTasksCount: 2,
        pendingLeaveRequestsCount: 0,
        pendingAttendanceCorrectionsCount: 1,
        unconfirmedTimesheetsCount: 0,
        openSalaryAdvancesCount: 1,
        blockingItemsCount: 5,
        cert03Readiness: 'missing_tax_code',
        d02DecreaseReadiness: 'needs_insurance_no',
        d02DecreaseListed: false,
        blockers,
      },
      {
        employeeId: '00000000-0000-7000-8000-000000000002',
        displayName: 'Trần Thị B',
        jobTitle: 'Bán hàng',
        departmentName: 'Kinh doanh',
        employeeStatus: 'ended',
        endedOn: '2026-03-31',
        asOfDate: '2026-03-31',
        inTargetMonth: true,
        estimatedFinalPayNet: '12000000',
        unusedLeaveDays: '0',
        leavePayoutEstimate: '0',
        openAdvanceClawbackTotal: '0',
        severanceEstimate: '0',
        totalNetPayable: '12000000',
        payrollRunId: null,
        payrollRunStatus: null,
        payrollLineId: null,
        settlementSynced: true,
        unreturnedAssetsCount: 0,
        pendingTasksCount: 0,
        pendingLeaveRequestsCount: 0,
        pendingAttendanceCorrectionsCount: 0,
        unconfirmedTimesheetsCount: 0,
        openSalaryAdvancesCount: 0,
        blockingItemsCount: 0,
        cert03Readiness: 'issued',
        d02DecreaseReadiness: 'reported',
        d02DecreaseListed: true,
        blockers: [],
      },
    ];

    const agg = aggregateOffboardingHubTotals(rows, 1);
    expect(agg.totals.employeeCount).toBe(2);
    expect(agg.totals.readyCount).toBe(1);
    expect(agg.totals.blockedCount).toBe(1);
    expect(agg.totals.erasedCount).toBe(1);
    expect(agg.totals.totalNetPayable).toBe('27700000');
    expect(agg.totals.cert03IssuedCount).toBe(1);
    expect(agg.totals.cert03MissingTaxCodeCount).toBe(1);
    expect(agg.totals.d02NeedsInsuranceNoCount).toBe(1);
    expect(agg.totals.d02ReportedCount).toBe(1);
    expect(agg.blockerCounts.unreturned_assets).toBe(1);
    expect(agg.blockerCounts.settlement_not_synced).toBe(1);
  });

  it('defensively parses malformed, stringified, and legacy-key payroll_line.inputs without throwing', () => {
    expect(safeParsePayrollInputs(null)).toMatchObject({
      allowances: [],
      advance: '0',
      advanceFromRequests: false,
    });
    expect(safeParsePayrollInputs('{not-valid-json')).toMatchObject({
      allowances: [],
      advance: '0',
      advanceFromRequests: false,
    });

    const stringified = JSON.stringify({
      allowances: [
        { label: 'Phụ cấp trách nhiệm', amount: '1500000', type: 'other', namedInContract: true },
      ],
      offboardingLeavePayout: '2000000',
      offboardingSeverance: '5000000',
      advance: '1000000',
      advanceFromRequests: true,
      legacyUnknownField: 'legacy-value',
    });
    const parsedLegacy = safeParsePayrollInputs(stringified);
    expect(parsedLegacy.allowances).toHaveLength(1);
    expect(parsedLegacy.allowances[0]?.amount).toBe('1500000');
    expect(parsedLegacy.offboardingLeavePayout).toBe('2000000');
    expect(parsedLegacy.offboardingSeverance).toBe('5000000');
    expect(parsedLegacy.advance).toBe('1000000');
    expect(parsedLegacy.advanceFromRequests).toBe(true);

    // Corrupted non-object JSON falls back cleanly in computeOffboardingSettlementFromData
    const settlement = computeOffboardingSettlementFromData({
      termsAsc: [{ effective_from: '2025-01-01', base_wage: '13000000' }],
      leaveRows: [],
      payLines: [
        { month: '2026-02', inputs: '{broken' },
        { month: '2026-01', inputs: { legacyUnknownKey: 123, allowances: [{ amount: 'bad' }] } },
      ],
      endedOn: '2026-03-20',
      today: '2026-03-20',
      allowEndBeforeStartFallback: true,
    });
    expect(settlement.asOfDate).toBe('2026-03-20');
  });
});
