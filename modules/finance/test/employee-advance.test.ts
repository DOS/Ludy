// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { journalIsBalanced } from '@ludy/l10n-vn';
import {
  buildSettlementJournalLines,
  computeClaimLinesDigest,
  evaluateAdvanceOverdue,
  evaluateExpenseClaimLines,
  isCashOrBankAccount,
  resolveClaimDelta,
  voucherTypeForPayout,
  type EvaluatedClaimLineInput,
} from '../src/domain/employee-advance.ts';

function makeLine(overrides: Partial<EvaluatedClaimLineInput> = {}): EvaluatedClaimLineInput {
  return {
    lineNo: 1,
    expenseDate: '2026-10-15',
    description: 'Chi phí tiếp khách',
    expenseAccount: '6428',
    amountNet: '1000000',
    vatAmount: '100000',
    vatDeductible: true,
    paymentMethod: 'cash',
    vendorName: 'Công ty TNHH ABC',
    vendorTaxCode: '0101234567',
    invoiceSeries: '1C26TAA',
    invoiceNumber: '0000123',
    invoiceDate: '2026-10-15',
    purchaseDocumentId: null,
    receiptFileId: null,
    ...overrides,
  };
}

describe('employee-advance domain (#10102)', () => {
  it('validates cash/bank accounts and maps voucher types', () => {
    expect(isCashOrBankAccount('111')).toBe(true);
    expect(isCashOrBankAccount('1111')).toBe(true);
    expect(isCashOrBankAccount('1121')).toBe(true);
    expect(isCashOrBankAccount('141')).toBe(false);
    expect(isCashOrBankAccount('6422')).toBe(false);

    expect(voucherTypeForPayout('1111', 'out')).toBe('cash_payment');
    expect(voucherTypeForPayout('1111', 'in')).toBe('cash_receipt');
    expect(voucherTypeForPayout('1121', 'out')).toBe('bank_debit');
    expect(voucherTypeForPayout('1121', 'in')).toBe('bank_credit');
  });

  it('evaluates overdue TK 141 advances deterministically with PII-free flags', () => {
    const overdueByDueDate = evaluateAdvanceOverdue({
      status: 'disbursed',
      advanceDate: '2026-09-01',
      dueDate: '2026-09-15',
      asOfDate: '2026-09-25',
    });
    expect(overdueByDueDate.isOverdue).toBe(true);
    expect(overdueByDueDate.daysOverdue).toBe(10);
    expect(overdueByDueDate.lyFlags).toEqual([{ code: 'overdue_advance_141', severity: 'warning', daysOverdue: 10 }]);

    const overdueDefault30d = evaluateAdvanceOverdue({
      status: 'partially_settled',
      advanceDate: '2026-08-01',
      dueDate: null,
      asOfDate: '2026-09-05',
    });
    expect(overdueDefault30d.isOverdue).toBe(true);
    expect(overdueDefault30d.daysOverdue).toBe(5);

    const settled = evaluateAdvanceOverdue({
      status: 'settled',
      advanceDate: '2026-01-01',
      dueDate: '2026-01-10',
      asOfDate: '2026-10-01',
    });
    expect(settled.isOverdue).toBe(false);
    expect(settled.lyFlags).toEqual([]);
  });

  it('blocks automatic Nợ 1331 on single cash line >= 5M VND from 2025-07-01', () => {
    const evaluated = evaluateExpenseClaimLines([
      makeLine({
        lineNo: 1,
        amountNet: '5000000',
        vatAmount: '500000',
        vatDeductible: true,
        paymentMethod: 'cash',
        invoiceDate: '2025-07-01',
      }),
    ]);

    expect(evaluated.hasVatNonCashRisk).toBe(true);
    expect(evaluated.blockingNonCashVatLineNos).toEqual([1]);
    expect(evaluated.lines[0]?.vatNonCashRisk).toBe(true);
    expect(evaluated.lines[0]?.blocksAutoVatDeduction).toBe(true);
    expect(evaluated.lyFlags).toEqual([
      {
        code: 'non_cash_vat_risk_5m',
        severity: 'blocker',
        lineNos: [1],
        count: 1,
        threshold: '5000000',
      },
    ]);
    // Strictly PII-free flags: no vendor name, tax code, or description.
    const serialized = JSON.stringify(evaluated.lyFlags);
    expect(serialized).not.toContain('0101234567');
    expect(serialized).not.toContain('ABC');
    expect(serialized).not.toContain('tiếp khách');
  });

  it('allows cash line >= 5M VND when vatDeductible is false (rolls VAT into expense) or paid by bank', () => {
    const nonDeductible = evaluateExpenseClaimLines([
      makeLine({
        lineNo: 1,
        amountNet: '5000000',
        vatAmount: '500000',
        vatDeductible: false,
        paymentMethod: 'cash',
      }),
    ]);
    expect(nonDeductible.hasVatNonCashRisk).toBe(true);
    expect(nonDeductible.blockingNonCashVatLineNos).toEqual([]);
    expect(nonDeductible.lyFlags[0]?.severity).toBe('warning');

    const bankPaid = evaluateExpenseClaimLines([
      makeLine({
        lineNo: 1,
        amountNet: '8000000',
        vatAmount: '800000',
        vatDeductible: true,
        paymentMethod: 'bank',
      }),
    ]);
    expect(bankPaid.hasVatNonCashRisk).toBe(false);
    expect(bankPaid.blockingNonCashVatLineNos).toEqual([]);
    expect(bankPaid.lyFlags).toEqual([]);
  });

  it('catches same-day same-seller split cash lines reaching 5M VND (Decree 181/2025/ND-CP Art. 26)', () => {
    const evaluated = evaluateExpenseClaimLines([
      makeLine({
        lineNo: 1,
        amountNet: '2500000',
        vatAmount: '250000',
        paymentMethod: 'cash',
        vendorTaxCode: '0309998887',
        invoiceDate: '2026-10-15',
      }),
      makeLine({
        lineNo: 2,
        amountNet: '2500000',
        vatAmount: '250000',
        paymentMethod: 'cash',
        vendorTaxCode: '0309998887',
        invoiceDate: '2026-10-15',
      }),
    ]);

    expect(evaluated.hasVatNonCashRisk).toBe(true);
    expect(evaluated.blockingNonCashVatLineNos).toEqual([1, 2]);
    expect(evaluated.totalAmount).toBe('5500000');
  });

  it('applies 20M VND threshold before 2025-07-01 and flags missing VAT invoice numbers', () => {
    const preJuly2025 = evaluateExpenseClaimLines([
      makeLine({
        lineNo: 1,
        amountNet: '6000000',
        vatAmount: '600000',
        paymentMethod: 'cash',
        invoiceDate: '2025-06-30',
        invoiceNumber: null,
      }),
    ]);
    expect(preJuly2025.hasVatNonCashRisk).toBe(false);
    expect(preJuly2025.hasMissingInvoice).toBe(true);
    expect(preJuly2025.lyFlags).toEqual([
      { code: 'missing_vat_invoice', severity: 'warning', lineNos: [1], count: 1 },
    ]);
  });

  it('resolves advance settlement and direct reimbursement deltas accurately', () => {
    const exact = resolveClaimDelta({
      kind: 'advance_settlement',
      claimTotal: '5000000',
      openAdvanceRemaining: '5000000',
    });
    expect(exact).toEqual({
      ok: true,
      value: {
        deltaAmount: '0',
        deltaMode: 'none',
        needsPayoutAccount: false,
        advanceSettledIncrement: '5000000',
        nextAdvanceStatus: 'settled',
      },
    });

    const keepOpen = resolveClaimDelta({
      kind: 'advance_settlement',
      claimTotal: '3000000',
      openAdvanceRemaining: '5000000',
      requestedDeltaMode: 'keep_open',
    });
    expect(keepOpen).toEqual({
      ok: true,
      value: {
        deltaAmount: '-2000000',
        deltaMode: 'keep_open',
        needsPayoutAccount: false,
        advanceSettledIncrement: '3000000',
        nextAdvanceStatus: 'partially_settled',
      },
    });

    const refundNow = resolveClaimDelta({
      kind: 'advance_settlement',
      claimTotal: '3000000',
      openAdvanceRemaining: '5000000',
      requestedDeltaMode: 'refund_now',
    });
    expect(refundNow).toEqual({
      ok: true,
      value: {
        deltaAmount: '-2000000',
        deltaMode: 'refund_now',
        needsPayoutAccount: true,
        advanceSettledIncrement: '5000000',
        nextAdvanceStatus: 'settled',
      },
    });

    const payoutNow = resolveClaimDelta({
      kind: 'advance_settlement',
      claimTotal: '6500000',
      openAdvanceRemaining: '5000000',
      requestedDeltaMode: 'payout_now',
    });
    expect(payoutNow).toEqual({
      ok: true,
      value: {
        deltaAmount: '1500000',
        deltaMode: 'payout_now',
        needsPayoutAccount: true,
        advanceSettledIncrement: '5000000',
        nextAdvanceStatus: 'settled',
      },
    });

    const direct = resolveClaimDelta({
      kind: 'direct_reimbursement',
      claimTotal: '1200000',
      openAdvanceRemaining: null,
    });
    expect(direct).toEqual({
      ok: true,
      value: {
        deltaAmount: '0',
        deltaMode: 'payout_now',
        needsPayoutAccount: true,
        advanceSettledIncrement: '0',
        nextAdvanceStatus: null,
      },
    });
  });

  it('builds balanced settlement journal lines for deductible VAT, non-deductible VAT, and pre-booked 331 purchase docs', () => {
    const employeeId = '00000000-0000-7000-8000-000000000001';
    const supplierId = '00000000-0000-7000-8000-000000000002';
    const lines = buildSettlementJournalLines({
      employeePartyId: employeeId,
      lines: [
        {
          lineNo: 1,
          description: 'Tiền phòng khách sạn',
          expenseAccount: '6428',
          amountNet: '2000000',
          vatAmount: '200000',
          vatDeductible: true,
          total: '2200000',
          purchaseDocumentId: null,
        },
        {
          lineNo: 2,
          description: 'Tiền ăn không khấu trừ VAT',
          expenseAccount: '6428',
          amountNet: '5000000',
          vatAmount: '500000',
          vatDeductible: false,
          total: '5500000',
          purchaseDocumentId: null,
        },
        {
          lineNo: 3,
          description: 'Thanh toán hóa đơn đã ghi nhận NCC',
          expenseAccount: '6422',
          amountNet: '1000000',
          vatAmount: '100000',
          vatDeductible: true,
          total: '1100000',
          purchaseDocumentId: '00000000-0000-7000-8000-000000000003',
          supplierPartyId: supplierId,
        },
      ],
    });

    expect(journalIsBalanced(lines)).toBe(true);
    expect(lines).toEqual([
      { lineNo: 1, accountCode: '6428', debit: '2000000', credit: '0', partyId: null, memo: 'Tiền phòng khách sạn' },
      { lineNo: 2, accountCode: '1331', debit: '200000', credit: '0', partyId: null, memo: 'Thuế GTGT đầu vào - Tiền phòng khách sạn' },
      { lineNo: 3, accountCode: '6428', debit: '5500000', credit: '0', partyId: null, memo: 'Tiền ăn không khấu trừ VAT' },
      { lineNo: 4, accountCode: '331', debit: '1100000', credit: '0', partyId: supplierId, memo: 'Thanh toán hóa đơn đã ghi nhận NCC' },
      { lineNo: 5, accountCode: '141', debit: '0', credit: '8800000', partyId: employeeId, memo: 'Quyết toán tạm ứng nhân viên' },
    ]);
  });

  it('computes stable tamper-sensitive lines digest', () => {
    const base = {
      claimId: '00000000-0000-7000-8000-000000000010',
      partyId: '00000000-0000-7000-8000-000000000011',
      kind: 'direct_reimbursement' as const,
      advanceId: null,
      claimDate: '2026-10-15',
      totalNet: '1000000',
      totalVat: '100000',
      totalAmount: '1100000',
      deltaAmount: '0',
      deltaMode: 'payout_now' as const,
      payoutAccount: '1111',
      lines: [
        {
          lineNo: 1,
          expenseDate: '2026-10-15',
          expenseAccount: '6422',
          amountNet: '1000000',
          vatAmount: '100000',
          vatDeductible: true,
          total: '1100000',
          paymentMethod: 'cash' as const,
          vendorTaxCode: null,
          invoiceSeries: null,
          invoiceNumber: null,
          invoiceDate: null,
          purchaseDocumentId: null,
        },
      ],
    };
    const d1 = computeClaimLinesDigest(base);
    const d2 = computeClaimLinesDigest({ ...base, totalAmount: '1100000.00' });
    const d3 = computeClaimLinesDigest({ ...base, payoutAccount: '1121' });
    expect(d1).toMatch(/^[0-9a-f]{64}$/);
    expect(d1).toBe(d2);
    expect(d1).not.toBe(d3);
  });
});
