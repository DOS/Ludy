// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 27 (S27-2, #8651): Unit tests for offboarding-pack pure logic:
// formula-injection neutralization, blocker conflict & override evaluation, sequential 03/TNCN allocation,
// D02-LT decrease listing, PDPL HR_ERASED_NAME redaction, and 4-sheet Excel workbook generation.
import { describe, expect, it } from 'vitest';
import {
  HR_ERASED_NAME,
  type HrOffboardingPackSummary,
} from '@ludy/kernel-contract';
import {
  allocateSequential03TncnRef,
  assertDraftSettlementPayLineCalculable,
  buildD02LtListing,
  buildOffboardingPackWorkbook,
  evaluateOffboardingBlockers,
  inspectFilingPackWorkbook,
  sanitizeOffboardingText,
  type DeclarationDocument,
  type DeclarationEmployer,
} from '../src/index.ts';
import {
  computeOffboardingSettlementFromData,
  createSequential03TncnAllocator,
  derivePriorSettledMonths,
  deriveUnemploymentInsuredMonthsFromPayLines,
  formatSettlementSnapshotNote,
  parseSettlementSnapshotNote,
} from '../src/stage8d.ts';

// Synthetic MSTs/BHXH numbers failing Vietnamese MST checksum
const SYNTHETIC_EMPLOYER_MST = '8899001122';
const SYNTHETIC_ALT_MST = '8123456790';
const RAW_CERT_REF_SAMPLE = '03TNCN-2026-0099';

describe('HR Stage 27 (S27-2) offboarding-pack unit logic (#8651)', () => {
  it('neutralizes Excel formula injection prefixes and em/en dashes', () => {
    expect(sanitizeOffboardingText('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
    expect(sanitizeOffboardingText('+CMD|calc')).toBe("'+CMD|calc");
    expect(sanitizeOffboardingText('-1+1')).toBe("'-1+1");
    expect(sanitizeOffboardingText('@HYPERLINK("http://evil")')).toBe('\'@HYPERLINK("http://evil")');
    expect(sanitizeOffboardingText('\t=1+1')).toBe("'\t=1+1");
    expect(sanitizeOffboardingText('\r=1+1')).toBe("'\r=1+1");
    expect(sanitizeOffboardingText('  =IMPORTXML()')).toBe("'  =IMPORTXML()");
    expect(sanitizeOffboardingText('Lương \u2014 Thưởng \u2013 Khác')).toBe('Lương - Thưởng - Khác');
    expect(sanitizeOffboardingText('Nguyễn Văn An')).toBe('Nguyễn Văn An');
    expect(sanitizeOffboardingText('')).toBe('');
  });

  it('evaluates offboarding blockers deterministically and honors overrideNote', () => {
    const clean = evaluateOffboardingBlockers(
      {
        unreturnedAssetsCount: 0,
        pendingTasksCount: 0,
        openSalaryAdvancesCount: 0,
        pendingLeaveRequestsCount: 0,
        pendingAttendanceCorrectionsCount: 0,
        unconfirmedTimesheetsCount: 0,
      },
      null,
    );
    expect(clean).toEqual({ blocked: false, errorCode: null, message: null });

    const assetBlocked = evaluateOffboardingBlockers(
      {
        unreturnedAssetsCount: 2,
        pendingTasksCount: 1,
        openSalaryAdvancesCount: 1,
        pendingLeaveRequestsCount: 0,
        pendingAttendanceCorrectionsCount: 0,
        unconfirmedTimesheetsCount: 0,
      },
      null,
      'LAP-01 (MacBook), KEY-02 (The tu)',
    );
    expect(assetBlocked.blocked).toBe(true);
    expect(assetBlocked.errorCode).toBe('HR_UNRETURNED_ASSETS');
    expect(assetBlocked.message).toContain('LAP-01');

    const advLeaveBlocked = evaluateOffboardingBlockers(
      {
        unreturnedAssetsCount: 0,
        pendingTasksCount: 0,
        openSalaryAdvancesCount: 1,
        pendingLeaveRequestsCount: 1,
        pendingAttendanceCorrectionsCount: 1,
        unconfirmedTimesheetsCount: 1,
      },
      '   ',
    );
    expect(advLeaveBlocked.blocked).toBe(true);
    expect(advLeaveBlocked.errorCode).toBe('HR_OFFBOARDING_INCOMPLETE');
    expect(advLeaveBlocked.message).toContain('tạm ứng');
    expect(advLeaveBlocked.message).toContain('nghỉ phép');
    expect(advLeaveBlocked.message).toContain('sửa công');
    expect(advLeaveBlocked.message).toContain('chấm công');

    const overridden = evaluateOffboardingBlockers(
      {
        unreturnedAssetsCount: 1,
        pendingTasksCount: 2,
        openSalaryAdvancesCount: 1,
        pendingLeaveRequestsCount: 1,
        pendingAttendanceCorrectionsCount: 0,
        unconfirmedTimesheetsCount: 1,
      },
      'Đã đối trừ tài sản và tạm ứng trên biên bản thanh lý cuối kỳ',
    );
    expect(overridden).toEqual({ blocked: false, errorCode: null, message: null });
  });

  it('allocates sequential non-colliding 03/TNCN certificate references matching Stage 25', () => {
    const first = allocateSequential03TncnRef({
      taxYear: 2026,
      existingRefs: [],
      alreadyIssuedCount: 0,
    });
    expect(first.ref).toBe('03TNCN-2026-0001');

    const second = allocateSequential03TncnRef({
      taxYear: 2026,
      existingRefs: ['03TNCN-2026-0001', 'MANUAL-REF-01'],
      alreadyIssuedCount: 2,
    });
    expect(second.ref).toBe('03TNCN-2026-0003');

    const skipCollision = allocateSequential03TncnRef({
      taxYear: 2026,
      existingRefs: ['03TNCN-2026-0002', '03TNCN-2026-0003'],
      alreadyIssuedCount: 1,
    });
    expect(skipCollision.ref).toBe('03TNCN-2026-0004');

    const batchAllocator = createSequential03TncnAllocator({
      taxYear: 2026,
      existingRefs: ['03TNCN-2026-0001', '03TNCN-2026-0003'],
      alreadyIssuedCount: 1,
    });
    expect(batchAllocator.next()).toBe('03TNCN-2026-0004');
    expect(batchAllocator.next()).toBe('03TNCN-2026-0005');
  });

  it('accepts pending and calculated draft pay lines while rejecting refused draft lines', () => {
    expect(() => assertDraftSettlementPayLineCalculable('pending')).not.toThrow();
    expect(() => assertDraftSettlementPayLineCalculable('calculated')).not.toThrow();
    expect(() => assertDraftSettlementPayLineCalculable('refused')).toThrow(
      /HR_OFFBOARDING_PAYROLL_LINE_NOT_CALCULATED|chưa ở trạng thái đã tính/,
    );
  });

  it('builds D02-LT decrease rows and formula-injection-safe 4-sheet Offboarding Pack .xlsx', async () => {
    const employer: DeclarationEmployer = {
      name: '=HYPERLINK("https://example.invalid","Cong ty ABC")',
      taxCode: SYNTHETIC_EMPLOYER_MST,
      address: '+123 Nguyen Hue, TP.HCM',
    };

    const emp1 = '00000000-0000-7000-8000-000000000101';
    const emp2 = '00000000-0000-7000-8000-000000000102';

    const d02 = buildD02LtListing({
      month: '2026-08',
      employer,
      persons: [
        {
          employeeId: emp1,
          name: '=SUM(A1:A2)',
          birthDate: '1994-05-12',
          taxCode: null,
          insuranceNumber: null,
          identityNumber: null,
          position: '=CMD|calc',
          workplace: 'Kinh doanh',
          contracts: [{ effectiveFrom: '2024-01-01', contractType: 'indefinite' }],
          startedOn: '2024-01-01',
          endedOn: '2026-08-25',
          finalizationAuthorizedYears: [],
        },
        {
          employeeId: emp2,
          name: HR_ERASED_NAME,
          birthDate: null,
          taxCode: null,
          insuranceNumber: null,
          identityNumber: null,
          position: null,
          workplace: null,
          contracts: [],
          startedOn: '2023-03-01',
          endedOn: '2026-08-15',
          finalizationAuthorizedYears: [],
        },
      ],
      lines: [
        {
          month: '2026-08',
          employeeId: emp1,
          kind: 'pay',
          gross: '20000000',
          employeeInsurance: '2100000',
          employerInsurance: '4300000',
          unionFee: '400000',
          taxableIncome: '17900000',
          pit: '450000',
          breakdown: {
            insurance: {
              suspended: null,
              funds: [
                { fund: 'retirement_death', wage: '20000000', employee: '1600000', employer: '2800000' },
                { fund: 'sickness_maternity', wage: '20000000', employee: '0', employer: '600000' },
                { fund: 'work_accident', wage: '20000000', employee: '0', employer: '100000' },
                { fund: 'health', wage: '20000000', employee: '300000', employer: '600000' },
                { fund: 'unemployment', wage: '20000000', employee: '200000', employer: '200000' },
              ],
            },
            tax: {
              mode: 'progressive',
              exemptMealCash: '0',
              exemptOvertime: '0',
              exemptNightWork: '0',
              personalDeduction: '11000000',
              dependentDeduction: '0',
              pensionDeduction: '0',
              assessableIncome: '6900000',
            },
          },
          adjustsMonth: null,
        },
      ],
      previousLines: [
        {
          month: '2026-07',
          employeeId: emp1,
          kind: 'pay',
          gross: '20000000',
          employeeInsurance: '2100000',
          employerInsurance: '4300000',
          unionFee: '400000',
          taxableIncome: '17900000',
          pit: '450000',
          breakdown: {
            insurance: {
              suspended: null,
              funds: [
                { fund: 'retirement_death', wage: '20000000', employee: '1600000', employer: '2800000' },
                { fund: 'sickness_maternity', wage: '20000000', employee: '0', employer: '600000' },
                { fund: 'work_accident', wage: '20000000', employee: '0', employer: '100000' },
                { fund: 'health', wage: '20000000', employee: '300000', employer: '600000' },
                { fund: 'unemployment', wage: '20000000', employee: '200000', employer: '200000' },
              ],
            },
            tax: {
              mode: 'progressive',
              exemptMealCash: '0',
              exemptOvertime: '0',
              exemptNightWork: '0',
              personalDeduction: '11000000',
              dependentDeduction: '0',
              pensionDeduction: '0',
              assessableIncome: '6900000',
            },
          },
          adjustsMonth: null,
        },
        {
          month: '2026-07',
          employeeId: emp2,
          kind: 'pay',
          gross: '15000000',
          employeeInsurance: '1575000',
          employerInsurance: '3225000',
          unionFee: '300000',
          taxableIncome: '13425000',
          pit: '120000',
          breakdown: {
            insurance: {
              suspended: null,
              funds: [
                { fund: 'retirement_death', wage: '15000000', employee: '1200000', employer: '2100000' },
                { fund: 'sickness_maternity', wage: '15000000', employee: '0', employer: '450000' },
                { fund: 'work_accident', wage: '15000000', employee: '0', employer: '75000' },
                { fund: 'health', wage: '15000000', employee: '225000', employer: '450000' },
                { fund: 'unemployment', wage: '15000000', employee: '150000', employer: '150000' },
              ],
            },
            tax: {
              mode: 'progressive',
              exemptMealCash: '0',
              exemptOvertime: '0',
              exemptNightWork: '0',
              personalDeduction: '11000000',
              dependentDeduction: '0',
              pensionDeduction: '0',
              assessableIncome: '2425000',
            },
          },
          adjustsMonth: null,
        },
      ],
      approvedMonths: ['2026-07', '2026-08'],
    });

    const decreaseRows = (d02.document.sheets[0]?.rows ?? []).filter((r) => r.movement === 'Giảm lao động');
    expect(decreaseRows).toHaveLength(2);
    expect(decreaseRows[0]?.effectiveOn).toBe('2026-08-25');
    expect(decreaseRows[1]?.effectiveOn).toBe('2026-08-15');

    const d02DecreaseDoc: DeclarationDocument = {
      ...d02.document,
      sheets: [{ ...d02.document.sheets[0]!, rows: decreaseRows }],
    };

    const summary: HrOffboardingPackSummary = {
      legalEntityId: '00000000-0000-7000-8000-000000000001',
      legalEntityName: employer.name,
      month: '2026-08',
      ready: true,
      totalDepartingCount: 2,
      settledCount: 1,
      blockedCount: 1,
      readyToCloseCount: 1,
      totalFinalPayNet: '17450000',
      totalUnusedLeavePayout: '2307692',
      totalAdvanceClawback: '3000000',
      totalSeverance: '10000000',
      totalEstimatedSettlement: '12307692',
      certificate03IssuedCount: 1,
      d02DecreaseCount: 2,
      employees: [
        {
          employeeId: emp1,
          displayName: '=SUM(A1:A2)',
          departmentName: 'Kinh doanh',
          jobTitle: '=CMD|calc',
          employeeStatus: 'ended',
          endedOn: '2026-08-25',
          erased: false,
          unreturnedAssetsCount: 1,
          pendingTasksCount: 0,
          completedOrWaivedTasksCount: 4,
          pendingLeaveRequestsCount: 0,
          pendingAttendanceCorrectionsCount: 0,
          unconfirmedTimesheetsCount: 0,
          openSalaryAdvancesCount: 1,
          openSalaryAdvanceAmount: '3000000',
          blockingItemsCount: 2,
          blocked: true,
          unusedLeaveDays: '3',
          estimatedLeavePayoutAmount: '2307692',
          severanceAmount: '10000000',
          payrollGross: '20000000',
          payrollPit: '450000',
          payrollNet: '17450000',
          totalSettlementAmount: '12307692',
          certificate03Issued: true,
          pitAuthorizationStatus: 'not_applicable',
          d02DecreaseIncluded: true,
          eligibleToSettle: false,
        },
        {
          employeeId: emp2,
          displayName: HR_ERASED_NAME,
          departmentName: null,
          jobTitle: null,
          employeeStatus: 'ended',
          endedOn: '2026-08-15',
          erased: true,
          unreturnedAssetsCount: 0,
          pendingTasksCount: 0,
          completedOrWaivedTasksCount: 4,
          pendingLeaveRequestsCount: 0,
          pendingAttendanceCorrectionsCount: 0,
          unconfirmedTimesheetsCount: 0,
          openSalaryAdvancesCount: 0,
          openSalaryAdvanceAmount: '0',
          blockingItemsCount: 0,
          blocked: false,
          unusedLeaveDays: '0',
          estimatedLeavePayoutAmount: '0',
          severanceAmount: '0',
          payrollGross: '0',
          payrollPit: '0',
          payrollNet: '0',
          totalSettlementAmount: '0',
          certificate03Issued: false,
          pitAuthorizationStatus: 'not_applicable',
          d02DecreaseIncluded: true,
          eligibleToSettle: false,
        },
      ],
      warnings: [],
    };

    const bytes = await buildOffboardingPackWorkbook({
      summary,
      employer,
      employeeRows: [
        {
          preview: summary.employees[0]!,
          baseWage: '20000000',
          taxableIncome: '17900000',
          advanceDeductionInPayroll: '0',
          unreturnedAssetLabels: ['=LAP-01 - Laptop'],
          note: '-Chua tra tai san',
        },
        {
          preview: summary.employees[1]!,
          baseWage: '15000000',
          taxableIncome: '0',
          advanceDeductionInPayroll: '0',
          unreturnedAssetLabels: [],
          note: 'Hồ sơ đã xóa thông tin định danh theo PDPL',
        },
      ],
      d02DecreaseDoc,
    });

    const parsed = await inspectFilingPackWorkbook(bytes);
    expect(parsed.sheetNames).toEqual([
      'Tong hop nghi viec',
      'Quyet toan luong-phep-ung',
      'Bao giam D02-LT',
      '03-TNCN & Tai san',
    ]);
    expect(parsed.formulaCells).toBe(0);
    expect(parsed.stringValues).toContain("'=SUM(A1:A2)");
    expect(parsed.stringValues).toContain("'=CMD|calc");
    expect(parsed.stringValues).toContain("'+123 Nguyen Hue, TP.HCM");
    expect(parsed.stringValues).toContain("'-Chua tra tai san");
    expect(parsed.stringValues).toContain(HR_ERASED_NAME);
    expect(parsed.stringValues.join('\n')).not.toContain(RAW_CERT_REF_SAMPLE);
    expect(parsed.stringValues.join('\n')).not.toContain(SYNTHETIC_ALT_MST);
  });

  it('derives BHTN insured months and prior settled months and flags incomplete severance history (#8687)', () => {
    const insuredBreakdown = (suspended: string | null = null, unempEmp = '200000') => ({
      insurance: {
        suspended,
        funds: [
          { fund: 'retirement_death', wage: '20000000', employee: '1600000', employer: '2800000' },
          { fund: 'unemployment', wage: '20000000', employee: unempEmp, employer: unempEmp },
        ],
      },
    });

    // 14 months worked (2025-07-01 .. 2026-08-31): 10 months BHTN insured, 4 months suspended -> qualifying = 4 (0.5 yr)
    const fullHistoryMonths = [
      '2025-07',
      '2025-08',
      '2025-09',
      '2025-10',
      '2025-11',
      '2025-12',
      '2026-01',
      '2026-02',
      '2026-03',
      '2026-04',
      '2026-05',
      '2026-06',
      '2026-07',
      '2026-08',
    ];
    const fullPayLines = fullHistoryMonths.map((m, idx) => ({
      month: m,
      inputs: { allowances: [] },
      breakdown: idx < 10 ? insuredBreakdown(null, '200000') : insuredBreakdown('unpaid_leave', '0'),
    }));

    const insuredDerived = deriveUnemploymentInsuredMonthsFromPayLines(fullPayLines, '2025-07-01', '2026-08-31');
    expect(insuredDerived.unemploymentInsuredMonths).toBe(10);
    expect(insuredDerived.verifiedMonths.size).toBe(14);

    const verifiedSettlement = computeOffboardingSettlementFromData({
      termsAsc: [{ effective_from: '2025-07-01', base_wage: '20000000' }],
      leaveRows: [],
      payLines: fullPayLines,
      endedOn: '2026-08-31',
      today: '2026-08-31',
    });
    expect(verifiedSettlement.unemploymentInsuredMonths).toBe(10);
    expect(verifiedSettlement.priorSettledMonths).toBe(0);
    expect(verifiedSettlement.severanceInputsIncomplete).toBe(false);
    // 14 - 10 = 4 qualifying months -> 0.5 years * 0.5 * 20,000,000 = 5,000,000
    expect(verifiedSettlement.severanceAmount).toBe('5000000');

    // Prior settlement snapshot (< asOfMonth) reduces qualifying months accurately; same-month snapshot is ignored
    const snapshotNote = formatSettlementSnapshotNote('Ghi chu thu cong', {
      month: '2026-02',
      leave: '0',
      severance: '5000000',
      total: '5000000',
      insuredMonths: 10,
      priorSettled: 0,
      settledMonths: 4,
      incomplete: false,
      mode: 'synced_to_draft_payroll',
    });
    expect(parseSettlementSnapshotNote(snapshotNote)).toEqual({ month: '2026-02', settledMonths: 4 });

    const withPriorTask = computeOffboardingSettlementFromData({
      termsAsc: [{ effective_from: '2025-07-01', base_wage: '20000000' }],
      leaveRows: [],
      payLines: fullPayLines,
      endedOn: '2026-08-31',
      today: '2026-08-31',
      settlementTasks: [
        { note: snapshotNote },
        {
          note: formatSettlementSnapshotNote(null, {
            month: '2026-08',
            leave: '0',
            severance: '5000000',
            total: '5000000',
            insuredMonths: 10,
            priorSettled: 4,
            settledMonths: 1,
            incomplete: false,
            mode: 'synced_to_draft_payroll',
          }),
        },
      ],
    });
    expect(withPriorTask.priorSettledMonths).toBe(4);
    // 14 worked - 10 BHTN - 4 prior settled = 0 qualifying months -> 0 severance
    expect(withPriorTask.severanceAmount).toBe('0');

    const priorUnverified = derivePriorSettledMonths({
      asOfMonth: '2026-08',
      settlementTasks: [],
      payLines: [{ month: '2026-01', inputs: { offboardingSeverance: '5000000' } }],
    });
    expect(priorUnverified).toEqual({ priorSettledMonths: 0, hasUnverifiedPriorSettlement: true });

    // Missing payroll lines over a >= 12 month tenure flags severanceInputsIncomplete = true
    const partialSettlement = computeOffboardingSettlementFromData({
      termsAsc: [{ effective_from: '2025-07-01', base_wage: '20000000' }],
      leaveRows: [],
      payLines: fullPayLines.slice(-2),
      endedOn: '2026-08-31',
      today: '2026-08-31',
    });
    expect(partialSettlement.severanceInputsIncomplete).toBe(true);
    expect(partialSettlement.unemploymentInsuredMonths).toBe(0);

    // Partial exit month (2026-08-25 < 2026-08-31) does not count a 2026-08 insured line to offset an earlier unpaid month
    const partialExitLines = [
      ...fullPayLines.slice(0, 10),
      ...fullPayLines.slice(10, 13),
      {
        month: '2026-08',
        inputs: { allowances: [] },
        breakdown: insuredBreakdown(null, '200000'),
      },
    ];
    const partialExitDerived = deriveUnemploymentInsuredMonthsFromPayLines(
      partialExitLines,
      '2025-07-01',
      '2026-08-25',
    );
    expect(partialExitDerived.unemploymentInsuredMonths).toBe(10);
    expect(partialExitDerived.verifiedMonths.has('2026-08')).toBe(false);

    // Partial-month suspension with actual employee/employer BHTN contribution counts, while wage-only or zero-contrib suspended month does not
    const partialSuspensionLines = [
      {
        month: '2026-01',
        inputs: { allowances: [] },
        breakdown: {
          insurance: {
            suspended: 'unpaid_leave',
            funds: [{ fund: 'unemployment', wage: '20000000', employee: '100000', employer: '0' }],
          },
        },
      },
      {
        month: '2026-02',
        inputs: { allowances: [] },
        breakdown: {
          insurance: {
            suspended: 'unpaid_leave',
            funds: [{ fund: 'unemployment', wage: '20000000', employee: '0', employer: '0' }],
          },
        },
      },
    ];
    const partialSuspensionDerived = deriveUnemploymentInsuredMonthsFromPayLines(
      partialSuspensionLines,
      '2026-01-01',
      '2026-02-28',
    );
    expect(partialSuspensionDerived.insuredMonths.has('2026-01')).toBe(true);
    expect(partialSuspensionDerived.insuredMonths.has('2026-02')).toBe(false);
    expect(partialSuspensionDerived.unemploymentInsuredMonths).toBe(1);
  });
});
