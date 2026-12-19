// SPDX-License-Identifier: AGPL-3.0-only
// Pure unit tests for Stage 39A S39A-2 (#10360):
// 1. Largest-remainder decimal.js VND allocation (`allocateVndByWeights`) guaranteeing 0 rounding drift.
// 2. Multi-branch payroll cost & cross-branch floater ledger (`computeBranchAllocationPure`)
//    guaranteeing SUM(lent) === SUM(borrowed) and exact run-total reconciliation.
// 3. Formula-safe 3-sheet ExcelJS export (`buildBranchPayrollCostWorkbook` + `inspectBranchPayrollCostWorkbook`).
import { describe, expect, it } from 'vitest';
import { money, toMoney } from '@ludy/l10n-vn';
import {
  allocateVndByWeights,
  buildBranchPayrollCostWorkbook,
  computeBranchAllocationPure,
  inspectBranchPayrollCostWorkbook,
} from '../src/branch-payroll-cost.ts';

describe('HR Stage 39A S39A-2 branch payroll cost pure calculations (#10360)', () => {
  it('allocates VND across prime-ratio weights with 0 drift and deterministic tie-breaking', () => {
    // 10,000,000 split 1:1:1 -> 3,333,333.333... each -> 1 VND remainder goes to lexicographically first bucketKey
    const equalThree = allocateVndByWeights('10000000', [
      { bucketKey: 'branch-c', weight: '8' },
      { bucketKey: 'branch-a', weight: '8' },
      { bucketKey: 'branch-b', weight: '8' },
    ]);
    expect(equalThree.get('branch-a')).toBe('3333334');
    expect(equalThree.get('branch-b')).toBe('3333333');
    expect(equalThree.get('branch-c')).toBe('3333333');
    const sumEqual = [...equalThree.values()].reduce((acc, v) => acc.plus(money(v)), money(0));
    expect(toMoney(sumEqual)).toBe('10000000');

    // Awkward prime weights 3:7:11 on 17,543,219 VND -> exact 0 drift
    const primeSplit = allocateVndByWeights('17543219', [
      { bucketKey: 'b1', weight: '3' },
      { bucketKey: 'b2', weight: '7' },
      { bucketKey: 'b3', weight: '11' },
    ]);
    const sumPrime = [...primeSplit.values()].reduce((acc, v) => acc.plus(money(v)), money(0));
    expect(toMoney(sumPrime)).toBe('17543219');

    // Zero total returns '0' for every bucket
    const zeroSplit = allocateVndByWeights('0', [
      { bucketKey: 'b1', weight: '5' },
      { bucketKey: 'b2', weight: '10' },
    ]);
    expect(zeroSplit.get('b1')).toBe('0');
    expect(zeroSplit.get('b2')).toBe('0');
  });

  it('reconciles multi-branch payroll totals to exact 0 VND drift and enforces floater lent === borrowed symmetry', () => {
    const locQ1 = '00000000-0000-4000-8000-000000000001';
    const locQ7 = '00000000-0000-4000-8000-000000000002';
    const locThuDuc = '00000000-0000-4000-8000-000000000003';

    const result = computeBranchAllocationPure([
      // Floater employee: home Q1, works 120h in Q1, 40h in Q7, 24h in Thu Duc (total 184h)
      {
        employeeId: 'emp-1',
        homeLocationId: locQ1,
        grossVnd: '21345678',
        employerBhxhVnd: '3628765',
        employerBhytVnd: '640370',
        employerBhtnVnd: '213457',
        employerUnionVnd: '426914',
        overtimeVnd: '1850000',
        attendanceBonusVnd: '500000',
        perDayAllowanceVnd: '920000',
        netVnd: '18420111',
        employerCostVnd: '26255184',
        actualHoursByLocation: new Map([
          [locQ1, money('120')],
          [locQ7, money('40')],
          [locThuDuc, money('24')],
        ]),
        scheduledHoursByLocation: new Map(),
      },
      // Scheduled-hours fallback employee: home Q7, no attendance logs, scheduled 80h Q7 + 80h Q1
      {
        employeeId: 'emp-2',
        homeLocationId: locQ7,
        grossVnd: '15000001',
        employerBhxhVnd: '2550000',
        employerBhytVnd: '450000',
        employerBhtnVnd: '150000',
        employerUnionVnd: '300000',
        overtimeVnd: '0',
        attendanceBonusVnd: '300000',
        perDayAllowanceVnd: '600000',
        netVnd: '13200001',
        employerCostVnd: '18450001',
        actualHoursByLocation: new Map(),
        scheduledHoursByLocation: new Map([
          [locQ7, money('80')],
          [locQ1, money('80')],
        ]),
      },
      // Home-location fallback employee: home Thu Duc, no hours logged or scheduled
      {
        employeeId: 'emp-3',
        homeLocationId: locThuDuc,
        grossVnd: '12000000',
        employerBhxhVnd: '2040000',
        employerBhytVnd: '360000',
        employerBhtnVnd: '120000',
        employerUnionVnd: '240000',
        overtimeVnd: '0',
        attendanceBonusVnd: '0',
        perDayAllowanceVnd: '0',
        netVnd: '10740000',
        employerCostVnd: '14760000',
        actualHoursByLocation: new Map(),
        scheduledHoursByLocation: new Map(),
      },
      // HQ / Unassigned employee: no homeLocationId, no hours
      {
        employeeId: 'emp-4',
        homeLocationId: null,
        grossVnd: '10000000',
        employerBhxhVnd: '1700000',
        employerBhytVnd: '300000',
        employerBhtnVnd: '100000',
        employerUnionVnd: '200000',
        overtimeVnd: '0',
        attendanceBonusVnd: '0',
        perDayAllowanceVnd: '0',
        netVnd: '8950000',
        employerCostVnd: '12300000',
        actualHoursByLocation: new Map(),
        scheduledHoursByLocation: new Map(),
      },
    ]);

    expect(result.reconciliationDriftVnd).toBe('0');
    expect(result.totals.employerCostVnd).toBe('71765185');
    expect(result.totals.grossVnd).toBe('58345679');

    // Sum of all buckets across every VND field must match run totals with 0 drift
    const sumField = (pick: (b: (typeof result.buckets)[number]) => string) =>
      toMoney(result.buckets.reduce((acc, b) => acc.plus(money(pick(b))), money(0)));

    expect(sumField((b) => b.grossVnd)).toBe(result.totals.grossVnd);
    expect(sumField((b) => b.employerBhxhVnd)).toBe(result.totals.employerBhxhVnd);
    expect(sumField((b) => b.employerBhytVnd)).toBe(result.totals.employerBhytVnd);
    expect(sumField((b) => b.employerBhtnVnd)).toBe(result.totals.employerBhtnVnd);
    expect(sumField((b) => b.employerUnionVnd)).toBe(result.totals.employerUnionVnd);
    expect(sumField((b) => b.overtimeVnd)).toBe(result.totals.overtimeVnd);
    expect(sumField((b) => b.attendanceBonusVnd)).toBe(result.totals.attendanceBonusVnd);
    expect(sumField((b) => b.perDayAllowanceVnd)).toBe(result.totals.perDayAllowanceVnd);
    expect(sumField((b) => b.netVnd)).toBe(result.totals.netVnd);
    expect(sumField((b) => b.employerCostVnd)).toBe(result.totals.employerCostVnd);

    // Floater symmetry invariants: total lent === total borrowed in both hours and VND
    const totalHoursLent = result.buckets.reduce((acc, b) => acc.plus(money(b.floaterHoursLent)), money(0));
    const totalHoursBorrowed = result.buckets.reduce((acc, b) => acc.plus(money(b.floaterHoursBorrowed)), money(0));
    expect(totalHoursLent.equals(totalHoursBorrowed)).toBe(true);
    expect(totalHoursLent.toFixed(2)).toBe('144.00'); // 40 + 24 (emp-1) + 80 (emp-2)

    const totalCostLent = sumField((b) => b.floaterCostLentVnd);
    const totalCostBorrowed = sumField((b) => b.floaterCostBorrowedVnd);
    expect(totalCostLent).toBe(totalCostBorrowed);
    expect(money(totalCostLent).gt(0)).toBe(true);

    // Verify transfer pairs exist for Q1->Q7, Q1->ThuDuc, Q7->Q1
    expect(result.floaterTransfers).toHaveLength(3);
    const transferCostSum = toMoney(
      result.floaterTransfers.reduce((acc, t) => acc.plus(money(t.costVnd)), money(0)),
    );
    expect(transferCostSum).toBe(totalCostLent);

    // Verify HQ/Unassigned bucket captured emp-4
    const hqBucket = result.buckets.find((b) => b.workLocationId === null);
    expect(hqBucket?.employerCostVnd).toBe('12300000');
    expect(hqBucket?.allocationMethod).toBe('unassigned_hq');
  });

  it('produces a formula-safe 3-sheet ExcelJS workbook neutralizing injection payloads in branch names', async () => {
    const locQ1 = '00000000-0000-4000-8000-000000000001';
    const locQ7 = '00000000-0000-4000-8000-000000000002';

    const bytes = await buildBranchPayrollCostWorkbook({
      lang: 'vi',
      legalEntityName: '=HYPERLINK("http://evil.example","Cty ABC")',
      report: {
        legalEntityId: '00000000-0000-4000-8000-000000000099',
        month: '2026-08',
        runId: '00000000-0000-4000-8000-000000000088',
        runStatus: 'approved',
        hasBranches: true,
        frozen: true,
        frozenAt: '2026-09-01T00:00:00.000Z',
        priorMonth: '2026-07',
        totals: {
          employeeCount: 2,
          grossVnd: '30000000',
          employerBhxhVnd: '5100000',
          employerBhytVnd: '900000',
          employerBhtnVnd: '300000',
          employerUnionVnd: '600000',
          overtimeVnd: '1000000',
          attendanceBonusVnd: '500000',
          perDayAllowanceVnd: '800000',
          netVnd: '26000000',
          employerCostVnd: '36900000',
          floaterHoursLent: '40.00',
          floaterHoursBorrowed: '40.00',
          floaterCostLentVnd: '4500000',
          floaterCostBorrowedVnd: '4500000',
        },
        reconciliationDriftVnd: '0',
        branches: [
          {
            workLocationId: locQ1,
            branchCode: '=CN-Q1',
            branchName: '+CMD("calc") Quan 1',
            employeeCount: 1,
            grossVnd: '18000000',
            employerBhxhVnd: '3060000',
            employerBhytVnd: '540000',
            employerBhtnVnd: '180000',
            employerUnionVnd: '360000',
            overtimeVnd: '1000000',
            attendanceBonusVnd: '500000',
            perDayAllowanceVnd: '800000',
            netVnd: '15500000',
            employerCostVnd: '22140000',
            shareOfTotalPct: '60.00',
            floaterHoursLent: '40.00',
            floaterHoursBorrowed: '0.00',
            floaterCostLentVnd: '4500000',
            floaterCostBorrowedVnd: '0',
            allocationMethod: 'actual_hours',
            priorEmployerCostVnd: '15000000',
            momDeltaVnd: '7140000',
            momDeltaPct: '47.60',
            spikeFlag: true,
          },
          {
            workLocationId: locQ7,
            branchCode: '-CN-Q7',
            branchName: '@SUM(A1:A10) Quan 7',
            employeeCount: 1,
            grossVnd: '12000000',
            employerBhxhVnd: '2040000',
            employerBhytVnd: '360000',
            employerBhtnVnd: '120000',
            employerUnionVnd: '240000',
            overtimeVnd: '0',
            attendanceBonusVnd: '0',
            perDayAllowanceVnd: '0',
            netVnd: '10500000',
            employerCostVnd: '14760000',
            shareOfTotalPct: '40.00',
            floaterHoursLent: '0.00',
            floaterHoursBorrowed: '40.00',
            floaterCostLentVnd: '0',
            floaterCostBorrowedVnd: '4500000',
            allocationMethod: 'actual_hours',
            priorEmployerCostVnd: '14000000',
            momDeltaVnd: '760000',
            momDeltaPct: '5.43',
            spikeFlag: false,
          },
        ],
        floaterTransfers: [
          {
            fromLocationId: locQ1,
            fromBranchCode: '=CN-Q1',
            fromBranchName: '+CMD("calc") Quan 1',
            toLocationId: locQ7,
            toBranchCode: '-CN-Q7',
            toBranchName: '@SUM(A1:A10) Quan 7',
            floaterEmployeeCount: 1,
            hoursTransferred: '40.00',
            costVnd: '4500000',
          },
        ],
        deterministicChecks: [],
      },
    });

    const summary = await inspectBranchPayrollCostWorkbook(bytes);
    expect(summary.sheetNames).toHaveLength(3);
    expect(summary.formulaCells).toBe(0);
    expect(summary.branchRowCount).toBe(2);
    expect(summary.floaterRowCount).toBe(1);
    expect(summary.allTextValues.some((v) => /^'/.test(v) && v.includes('HYPERLINK'))).toBe(true);
    expect(summary.allTextValues.some((v) => /^'/.test(v) && v.includes('CMD("calc")'))).toBe(true);
    expect(summary.allTextValues.some((v) => /^'/.test(v) && v.includes('@SUM'))).toBe(true);
  });
});
