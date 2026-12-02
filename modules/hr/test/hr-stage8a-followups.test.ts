// SPDX-License-Identifier: AGPL-3.0-only
// Pure unit tests for HR Stage 8A P3 follow-ups (#5734):
// 1. `sumLineFigures` & `computePayrollDiff` separating non-taxable `expenseReimbursement` from `otherDeductions`
//    with `decimal.js` precision (zero JS float math)
// 2. `evaluateExpenseDuplicates` matching unrejected claims on `(invoice_number, amount, receipt_date)` or
//    `receipt_sha256` while ignoring rejected/cancelled claims and blank invoice numbers
import { describe, expect, it } from 'vitest';
import { zHrPayrollInputs } from '@ludy/kernel-contract';
import { money, toMoney } from '@ludy/l10n-vn';
import {
  computePayrollDiff,
  evaluateExpenseDuplicates,
  isUnrejectedExpenseStatus,
  normalizeExpenseInvoiceNumber,
  sumLineFigures,
  type DuplicateExpenseCandidate,
  type PreviewEmploymentMeta,
  type PreviewPeriodSnapshot,
  type PreviewSourceLine,
} from '../src/index.ts';

function makeLine(overrides: Partial<PreviewSourceLine> & { employeeId: string }): PreviewSourceLine {
  return {
    employmentId: 'term-1',
    kind: 'pay',
    status: 'calculated',
    inputs: zHrPayrollInputs.parse({}),
    figures: {
      gross: '20000000',
      employeeInsurance: '2100000',
      employerInsurance: '4300000',
      unionFee: '400000',
      taxableIncome: '20000000',
      pit: '300000',
      net: '17600000',
      employerCost: '24700000',
    },
    breakdown: { baseWage: '20000000', dependentsCounted: 0, taxMode: 'progressive' },
    hasFlags: false,
    ...overrides,
  };
}

function makeSnapshot(month: string, lines: PreviewSourceLine[]): PreviewPeriodSnapshot {
  return {
    runInfo: {
      runId: `run-${month}`,
      month,
      status: 'draft',
      approvedAt: null,
      headcount: new Set(lines.map((l) => l.employeeId)).size,
      refusedCount: 0,
      flaggedCount: 0,
    },
    workingDays: '26',
    lines,
    employments: new Map<string, PreviewEmploymentMeta>([
      ['term-1', { id: 'term-1', baseWage: '20000000', payBasis: 'monthly', hourlyRate: null, pieceRate: null }],
    ]),
  };
}

describe('Stage 8A follow-ups pure unit tests (#5734)', () => {
  it('separates non-taxable expenseReimbursement from otherDeductions in sumLineFigures and computePayrollDiff', () => {
    // Employee has 500,000 advance deduction + 3,000,000 non-taxable trip reimbursement -> net = 17,600,000 - 500,000 + 3,000,000 = 20,100,000
    const summed = sumLineFigures([
      {
        gross: '20000000',
        employeeInsurance: '2100000',
        employerInsurance: '4300000',
        unionFee: '400000',
        taxableIncome: '20000000',
        pit: '300000',
        net: '20100000',
        employerCost: '24700000',
        expenseReimbursement: '3000000',
      },
    ]);

    expect(summed.expenseReimbursement).toBe('3000000');
    expect(summed.otherDeductions).toBe('500000');
    expect(summed.employeeDeductions).toBe('2900000');
    expect(
      toMoney(
        money(summed.gross)
          .minus(money(summed.employeeDeductions))
          .plus(money(summed.expenseReimbursement)),
      ),
    ).toBe(summed.net);

    const prior = makeSnapshot('2026-09', [
      makeLine({ employeeId: 'e1' }),
      makeLine({ employeeId: 'e2' }),
    ]);
    const current = makeSnapshot('2026-10', [
      // e1: ONLY non-taxable reimbursement of 3,000,000 -> emits ['expense_reimbursement'], zero false deduction_change
      makeLine({
        employeeId: 'e1',
        inputs: zHrPayrollInputs.parse({ expenseReimbursement: '3000000' }),
        figures: {
          gross: '20000000',
          employeeInsurance: '2100000',
          employerInsurance: '4300000',
          unionFee: '400000',
          taxableIncome: '20000000',
          pit: '300000',
          net: '20600000',
          employerCost: '24700000',
        },
        breakdown: {
          baseWage: '20000000',
          dependentsCounted: 0,
          taxMode: 'progressive',
          expenseReimbursement: '3000000',
        },
      }),
      // e2: 500,000 advance AND 500,000 reimbursement cancel out in net (netDelta === '0'), yet both deltas & reasons surface!
      makeLine({
        employeeId: 'e2',
        inputs: zHrPayrollInputs.parse({ advance: '500000', expenseReimbursement: '500000' }),
        figures: {
          gross: '20000000',
          employeeInsurance: '2100000',
          employerInsurance: '4300000',
          unionFee: '400000',
          taxableIncome: '20000000',
          pit: '300000',
          net: '17600000',
          employerCost: '24700000',
        },
        breakdown: {
          baseWage: '20000000',
          dependentsCounted: 0,
          taxMode: 'progressive',
          expenseReimbursement: '500000',
        },
      }),
    ]);

    const diff = computePayrollDiff({
      mode: 'draft_run',
      legalEntityId: 'entity-1',
      legalEntityName: 'Công ty Mẫu',
      month: '2026-10',
      current,
      prior,
      employees: new Map([
        ['e1', { displayName: 'Nhân viên 1', erased: false }],
        ['e2', { displayName: 'Nhân viên 2', erased: false }],
      ]),
      includeUnchanged: false,
    });

    expect(diff.totals.expenseReimbursement).toBe('3500000');
    expect(diff.totals.otherDeductions).toBe('500000');
    expect(diff.deltas.expenseReimbursementDelta).toBe('3500000');
    expect(diff.deltas.otherDeductionDelta).toBe('500000');
    expect(diff.deltas.employeeDeductionDelta).toBe('500000');
    expect(diff.deltas.netDelta).toBe('3000000');
    expect(
      toMoney(
        money(diff.deltas.grossDelta)
          .minus(money(diff.deltas.employeeDeductionDelta))
          .plus(money(diff.deltas.expenseReimbursementDelta)),
      ),
    ).toBe(diff.deltas.netDelta);

    const row1 = diff.rows.find((r) => r.employeeId === 'e1')!;
    expect(row1.reasons).toEqual(['expense_reimbursement']);
    expect(row1.otherDeductionDelta).toBe('0');
    expect(row1.employeeDeductionDelta).toBe('0');
    expect(row1.expenseReimbursementDelta).toBe('3000000');
    expect(row1.netDelta).toBe('3000000');

    const row2 = diff.rows.find((r) => r.employeeId === 'e2')!;
    expect(row2.changed).toBe(true);
    expect(row2.reasons).toEqual(['deduction_change', 'expense_reimbursement']);
    expect(row2.otherDeductionDelta).toBe('500000');
    expect(row2.expenseReimbursementDelta).toBe('500000');
    expect(row2.netDelta).toBe('0');

    // Fallback branch (e.g., adjustment-only prior vs pay current with both statutory deduction & reimbursement deltas)
    // emits BOTH deduction_change and expense_reimbursement together.
    const fallbackPrior = makeSnapshot('2026-09', [
      makeLine({
        employeeId: 'e3',
        kind: 'adjustment',
        figures: {
          gross: '20000000',
          employeeInsurance: '2000000',
          employerInsurance: '4300000',
          unionFee: '400000',
          taxableIncome: '20000000',
          pit: '300000',
          net: '17700000',
          employerCost: '24700000',
        },
        breakdown: null,
      }),
    ]);
    const fallbackCurr = makeSnapshot('2026-10', [
      makeLine({
        employeeId: 'e3',
        inputs: zHrPayrollInputs.parse({ expenseReimbursement: '1000000' }),
        figures: {
          gross: '0',
          employeeInsurance: '0',
          employerInsurance: '0',
          unionFee: '0',
          taxableIncome: '0',
          pit: '0',
          net: '1000000',
          employerCost: '0',
        },
        breakdown: {
          baseWage: '0',
          dependentsCounted: 0,
          taxMode: 'progressive',
          expenseReimbursement: '1000000',
        },
      }),
    ]);
    const fallbackDiff = computePayrollDiff({
      mode: 'draft_run',
      legalEntityId: 'entity-1',
      legalEntityName: 'Công ty Mẫu',
      month: '2026-10',
      current: fallbackCurr,
      prior: fallbackPrior,
      employees: new Map([['e3', { displayName: 'Nhân viên 3', erased: false }]]),
      includeUnchanged: false,
    });
    expect(fallbackDiff.rows[0]?.reasons).toContain('expense_reimbursement');
  });

  it('flags soft duplicate-receipt matches on unrejected claims while ignoring rejected, cancelled, and blank-invoice rows', () => {
    expect(normalizeExpenseInvoiceNumber('  INV-0091 ')).toBe('inv-0091');
    expect(normalizeExpenseInvoiceNumber('   ')).toBeNull();
    expect(normalizeExpenseInvoiceNumber(null)).toBeNull();
    expect(isUnrejectedExpenseStatus('draft')).toBe(true);
    expect(isUnrejectedExpenseStatus('submitted')).toBe(true);
    expect(isUnrejectedExpenseStatus('approved')).toBe(true);
    expect(isUnrejectedExpenseStatus('rejected')).toBe(false);
    expect(isUnrejectedExpenseStatus('cancelled')).toBe(false);

    const sha1 = '1'.repeat(64);
    const sha2 = '2'.repeat(64);
    const pool: DuplicateExpenseCandidate[] = [
      {
        id: 'c1',
        status: 'approved',
        invoiceNumber: 'INV-100',
        amount: '450000.00',
        expenseOn: '2026-10-15',
        receiptSha256: sha1,
      },
      {
        id: 'c2',
        status: 'submitted',
        invoiceNumber: ' inv-100 ',
        amount: '450000',
        expenseOn: '2026-10-15',
        receiptSha256: sha1,
      },
      {
        id: 'c3',
        status: 'draft',
        invoiceNumber: 'INV-OTHER',
        amount: '900000',
        expenseOn: '2026-10-18',
        receiptSha256: sha1,
      },
      {
        id: 'c4-rejected',
        status: 'rejected',
        invoiceNumber: 'INV-200',
        amount: '300000',
        expenseOn: '2026-10-16',
        receiptSha256: sha2,
      },
      {
        id: 'c5-after-reject',
        status: 'submitted',
        invoiceNumber: 'INV-200',
        amount: '300000',
        expenseOn: '2026-10-16',
        receiptSha256: sha2,
      },
      {
        id: 'c6-no-inv-a',
        status: 'submitted',
        invoiceNumber: null,
        amount: '50000',
        expenseOn: '2026-10-16',
        receiptSha256: null,
      },
      {
        id: 'c7-no-inv-b',
        status: 'submitted',
        invoiceNumber: null,
        amount: '50000',
        expenseOn: '2026-10-16',
        receiptSha256: null,
      },
    ];

    const evaluated = evaluateExpenseDuplicates(pool, pool);

    // c1 matches c2 (both tuple + sha1) and c3 (sha1) -> deduplicated matchCount = 2
    expect(evaluated.get('c1')).toEqual({
      duplicateWarning: true,
      duplicateMatchCount: 2,
      duplicateReasons: ['invoice_tuple', 'receipt_sha256'],
    });
    expect(evaluated.get('c2')).toEqual({
      duplicateWarning: true,
      duplicateMatchCount: 2,
      duplicateReasons: ['invoice_tuple', 'receipt_sha256'],
    });
    // c3 shares only sha1 with c1 and c2
    expect(evaluated.get('c3')).toEqual({
      duplicateWarning: true,
      duplicateMatchCount: 2,
      duplicateReasons: ['receipt_sha256'],
    });
    // c4 is rejected, so neither c4 nor c5-after-reject triggers a warning
    expect(evaluated.get('c4-rejected')).toEqual({
      duplicateWarning: false,
      duplicateMatchCount: 0,
      duplicateReasons: [],
    });
    expect(evaluated.get('c5-after-reject')).toEqual({
      duplicateWarning: false,
      duplicateMatchCount: 0,
      duplicateReasons: [],
    });
    // Two street meals without invoice_number or receipt_sha256 on same date/amount do NOT match
    expect(evaluated.get('c6-no-inv-a')?.duplicateWarning).toBe(false);
    expect(evaluated.get('c7-no-inv-b')?.duplicateWarning).toBe(false);
  });
});
