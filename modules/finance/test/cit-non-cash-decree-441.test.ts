// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Decree 441/2026/ND-CP CIT non-cash payment exceptions separated from VAT checks (#11958).
import { describe, expect, it } from 'vitest';
import {
  CIT_DECREE_441_CHECK_KIND,
  CIT_DECREE_441_LEGAL_REF_ID,
  CIT_DECREE_441_PROVENANCE,
  CIT_DECREE_441_REVIEW_LABEL_EN,
  CIT_DECREE_441_REVIEW_LABEL_VI,
  CIT_DECREE_441_REVIEW_STATUS,
  DECREE_441_SCAN_CAP,
  evaluateCitDecree441Exceptions,
  extractCitDecree441SettlementLinks,
  findCitDecree441PayrollCandidates,
  findCitDecree441PurchaseCandidates,
  resolveCitDecree441VoucherPurchaseAmounts,
  scanPaginatedDecree441Rows,
  sliceDecree441ScanRows,
} from '../src/domain/cit-non-cash-decree-441.ts';
import {
  VAT_NON_CASH_CHECK_KIND,
  evaluateVatNonCashChecks,
  findPaymentChecks,
} from '../src/domain/non-cash-payment.ts';
import {
  attachTaxRiskLegalCitations,
  evaluateTaxRiskAudit,
  type TaxRiskAuditFacts,
  type TaxRiskPair7Facts,
} from '../src/domain/tax-risk-audit.ts';

function basePair7(overrides: Partial<TaxRiskPair7Facts> = {}): TaxRiskPair7Facts {
  return {
    applicable: true,
    year: 2026,
    monthNumber: 12,
    today: '2026-12-31',
    hasRelatedPartyTransactions: false,
    interestExpense6351: '0',
    interestIncome515: '0',
    operatingProfit: '0',
    depreciation: '0',
    priorDisallowedInterestCarryforward: [],
    tk811TotalDebit: '0',
    tk811EntryCount: 0,
    tk811PenaltyEntryCount: 0,
    registeredCharterCapital: null,
    paidInCapital4111: '0',
    ytdWelfareExpense: '0',
    ytd334SalaryCredit: '0',
    citEstimateYtd: '0',
    provisionalPaid3334: '0',
    ...overrides,
  };
}

function baseAuditFacts(pair7: Partial<TaxRiskPair7Facts>): TaxRiskAuditFacts {
  return {
    month: `${pair7.year ?? 2026}-12`,
    legalEntityId: '00000000-0000-4000-8000-000000000001',
    regime: 'tt133',
    pair1InvoicesVat: {
      portalListUploaded: true,
      missingPortalCount: 0,
      amountMismatchCount: 0,
      supplementarySalesCount: 0,
      salesNumberGapCount: 0,
      rateSplitWarningCount: 0,
    },
    pair2VatLedger: {
      inputDifference: '0',
      outputDifference: '0',
      explainedByMarketplaceOrOpening: false,
    },
    pair3BankCashArAp: {
      bankMismatchCount: 0,
      bankMismatchTotal: '0',
      negativeCashDays: 0,
      balanceBreakCount: 0,
      unbookedBankLines: 0,
      duplicateLineCount: 0,
      unallocatedArApLines: 0,
      openStaffAdvances: 0,
      manualBankVoucherCount: 0,
    },
    pair4PayrollLedger: {
      account334NetDebit: '0',
      account338NetDebit: '0',
      reversedUnreplacedPayrollRuns: 0,
      pendingPayrollProposals: 0,
    },
    pair5StockLedger: {
      hasStockActivity: false,
      stockCloseOpen: false,
      stockPeriodClosed: false,
      negativeClosingItems: 0,
      inventory156Difference: '0',
      waitingShortage1381Applies: false,
      waitingShortage1381Balance: '0',
      cogs632Difference: '0',
    },
    pair6CashThresholdUnusual: {
      unresolvedNonCashInvoices: 1,
      unresolvedNonCashVatAtRisk: '500000',
      cashVouchersAboveThreshold: 0,
      cashVouchersAboveThresholdTotal: '0',
      unreviewedDuplicateInvoices: 0,
      unreviewedControlManual: 0,
      unreviewedAmountOutliers: 0,
      unreviewedNewAccounts: 0,
      unreviewedOffDay: 0,
    },
    pair7CitDeductibilityProvisional: basePair7(pair7),
  };
}

describe('VAT non-cash check separation (#11958)', () => {
  it('preserves existing VAT 5M rules unchanged and tags structured output as vat_non_cash_required', () => {
    const invoices = [
      { id: 'vat-1', issueDate: '2026-12-15', total: '3000000', paymentMethod: 'TM', sellerTaxCode: '0101234567' },
      { id: 'vat-2', issueDate: '2026-12-15', total: '2500000', paymentMethod: 'TM', sellerTaxCode: '0101234567' },
      { id: 'vat-bank', issueDate: '2026-12-15', total: '8000000', paymentMethod: 'CK', sellerTaxCode: '0109999999' },
    ];

    const raw = findPaymentChecks(invoices);
    expect(raw).toEqual(
      new Map([
        ['vat-1', 'same_day_total'],
        ['vat-2', 'same_day_total'],
      ]),
    );

    const structured = evaluateVatNonCashChecks(invoices);
    expect(structured).toHaveLength(2);
    for (const item of structured) {
      expect(item.kind).toBe(VAT_NON_CASH_CHECK_KIND);
      expect(item.taxScope).toBe('vat_input_deduction');
      expect(item.threshold).toBe('5000000');
      expect(item.reason).toBe('same_day_total');
    }
  });
});

describe('CIT Decree 441/2026/ND-CP exception candidates (#11958)', () => {
  it('flags same-seller same-day individual cash purchases totaling >= 5,000,000 VND (3M + 2.5M = 5.5M) in 2026+', () => {
    const candidates = findCitDecree441PurchaseCandidates([
      {
        id: 'cv-1',
        sourceKind: 'cash_voucher',
        transactionDate: '2026-12-15',
        amount: '3000000',
        partyId: 'seller-farmer-1',
        partyKind: 'person',
        sellerName: 'Nguyen Van A',
        description: 'Thu mua nong san truc tiep bang ke 01/TNDN dot 1',
      },
      {
        id: 'cv-2',
        sourceKind: 'cash_voucher',
        transactionDate: '2026-12-15',
        amount: '2500000',
        partyId: 'seller-farmer-1',
        partyKind: 'person',
        sellerName: 'Nguyen Van A',
        description: 'Thu mua nong san truc tiep bang ke 01/TNDN dot 2',
      },
      {
        id: 'cv-other-day',
        sourceKind: 'cash_voucher',
        transactionDate: '2026-12-16',
        amount: '3000000',
        partyId: 'seller-farmer-1',
        partyKind: 'person',
        sellerName: 'Nguyen Van A',
        description: 'Thu mua nong san dot 3',
      },
      {
        id: 'cv-other-seller',
        sourceKind: 'cash_voucher',
        transactionDate: '2026-12-15',
        amount: '3000000',
        partyId: 'seller-farmer-2',
        partyKind: 'person',
        sellerName: 'Tran Thi B',
        description: 'Thu mua nong san',
      },
    ]);

    expect(candidates).toHaveLength(2);
    expect(candidates.map((c) => c.id)).toEqual(['cv-1', 'cv-2']);
    for (const c of candidates) {
      expect(c.kind).toBe(CIT_DECREE_441_CHECK_KIND);
      expect(c.taxScope).toBe('cit_deductible_expense');
      expect(c.category).toBe('agricultural_or_01_tndn_cash_purchase');
      expect(c.triggerReason).toBe('same_day_total');
      expect(c.groupDayTotal).toBe('5500000');
      expect(c.status).toBe(CIT_DECREE_441_REVIEW_STATUS);
      expect(c.deductibilityConcluded).toBe(false);
      expect(c.provenance).toBe(CIT_DECREE_441_PROVENANCE);
      expect(c.legalRefId).toBe(CIT_DECREE_441_LEGAL_REF_ID);
      expect(c.labelVi).toBe(CIT_DECREE_441_REVIEW_LABEL_VI);
      expect(c.labelEn).toBe(CIT_DECREE_441_REVIEW_LABEL_EN);
      expect(c.evidenceChecklistVi.length).toBeGreaterThanOrEqual(3);
      expect(c.evidenceChecklistEn.length).toBeGreaterThanOrEqual(3);
    }
  });

  it('flags single >= 5M agricultural/01-TNDN cash purchases and ignores bank transfers, pre-2026 dates, and cross-source double counting', () => {
    const candidates = findCitDecree441PurchaseCandidates([
      {
        id: 'single-5m',
        sourceKind: 'purchase_document',
        transactionDate: '2026-12-20',
        amount: '5000000',
        paymentMethod: 'TM',
        partyKind: 'household',
        sellerName: 'Ho kinh doanh Minh Tam',
      },
      {
        id: 'bank-paid',
        sourceKind: 'purchase_document',
        transactionDate: '2026-12-20',
        amount: '9000000',
        paymentMethod: 'CK',
        partyKind: 'person',
        sellerName: 'Nguyen Van C',
      },
      {
        id: 'pre-2026',
        sourceKind: 'cash_voucher',
        transactionDate: '2025-12-31',
        amount: '6000000',
        partyKind: 'person',
        sellerName: 'Nguyen Van D',
        description: 'Bang ke 01/TNDN',
      },
      // Same seller, same day, but 3M purchase_document + 3M cash_voucher must not be summed across sourceKind
      {
        id: 'doc-3m',
        sourceKind: 'purchase_document',
        transactionDate: '2026-12-21',
        amount: '3000000',
        paymentMethod: 'TM',
        partyId: 'seller-x',
        partyKind: 'person',
      },
      {
        id: 'voucher-3m',
        sourceKind: 'cash_voucher',
        transactionDate: '2026-12-21',
        amount: '3000000',
        partyId: 'seller-x',
        partyKind: 'person',
      },
    ]);

    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.id).toBe('single-5m');
    expect(candidates[0]?.triggerReason).toBe('single');
    expect(candidates[0]?.amount).toBe('5000000');
  });

  it('flags 2026+ cash salary/bonus payments for difficult-area accountant verification and skips pre-2026 or BHXH remittances', () => {
    const candidates = findCitDecree441PayrollCandidates([
      {
        id: 'pay-1',
        voucherDate: '2026-12-25',
        amount: '8500000',
        description: 'Chi luong thang 12 bang tien mat',
        touchesAccount334: true,
      },
      {
        id: 'bonus-1',
        voucherDate: '2026-12-28',
        amount: '4000000',
        description: 'Chi thuong cuoi nam cho nhan vien',
      },
      {
        id: 'bhxh-1',
        voucherDate: '2026-12-25',
        amount: '3000000',
        payrollPaymentKind: 'insurance',
        description: 'Nop BHXH thang 12',
      },
      {
        id: 'union-1',
        voucherDate: '2026-12-25',
        amount: '1500000',
        payrollPaymentKind: 'union',
        description: 'Nop kinh phi cong doan thang 12',
      },
      {
        id: 'pay-2025',
        voucherDate: '2025-12-25',
        amount: '9000000',
        touchesAccount334: true,
        description: 'Chi luong thang 12/2025',
      },
    ]);

    expect(candidates).toHaveLength(2);
    expect(candidates.map((c) => c.id)).toEqual(['pay-1', 'bonus-1']);
    for (const c of candidates) {
      expect(c.category).toBe('difficult_area_cash_payroll_bonus');
      expect(c.deductibilityConcluded).toBe(false);
      expect(c.legalRefId).toBe(CIT_DECREE_441_LEGAL_REF_ID);
    }

    // Employee advances (TK 141) and non-purchase debits (3411 loan, 131 refund) must never be misclassified
    const excluded = findCitDecree441PurchaseCandidates([
      {
        id: 'adv-141',
        sourceKind: 'cash_voucher',
        transactionDate: '2026-12-20',
        amount: '6000000',
        partyId: 'emp-1',
        partyKind: 'person',
        description: 'Tam ung cong tac nhan vien',
        isEmployeeAdvance: true,
      },
      {
        id: 'loan-3411',
        sourceKind: 'cash_voucher',
        transactionDate: '2026-12-20',
        amount: '8000000',
        partyId: 'lender-1',
        partyKind: 'person',
        description: 'Tra no vay ca nhan',
        hasPurchaseDebitAccount: false,
      },
      {
        id: 'refund-131',
        sourceKind: 'cash_voucher',
        transactionDate: '2026-12-20',
        amount: '7000000',
        partyId: 'cust-1',
        partyKind: 'person',
        description: 'Hoan tien khach hang',
        hasPurchaseDebitAccount: false,
      },
    ]);
    expect(excluded).toHaveLength(0);

    // Lookalike Vietnamese phrases and 333x/338x tax remittances must never false-positive as cash payroll/bonus
    const falsePositivePhrases = findCitDecree441PayrollCandidates([
      { id: 'fp-1', voucherDate: '2026-12-20', amount: '6000000', description: 'Chi thường xuyên văn phòng' },
      { id: 'fp-2', voucherDate: '2026-12-20', amount: '6000000', description: 'Kiểm tra lượng hàng nhập kho' },
      { id: 'fp-3', voucherDate: '2026-12-20', amount: '6000000', description: 'Thu mua nông sản, số lượng tháng 12' },
      {
        id: 'fp-4',
        voucherDate: '2026-12-20',
        amount: '5000000',
        description: 'Nộp thuế TNCN từ tiền lương tháng 12',
        touchesRemittanceAccount: true,
      },
    ]);
    expect(falsePositivePhrases).toHaveLength(0);
  });

  it('aggregates purchase and payroll totals using decimal strings in evaluateCitDecree441Exceptions', () => {
    const result = evaluateCitDecree441Exceptions({
      purchases: [
        {
          id: 'p1',
          sourceKind: 'cash_voucher',
          transactionDate: '2026-12-15',
          amount: '3000000.5',
          partyId: 'farmer-1',
          partyKind: 'person',
        },
        {
          id: 'p2',
          sourceKind: 'cash_voucher',
          transactionDate: '2026-12-15',
          amount: '2500000.5',
          partyId: 'farmer-1',
          partyKind: 'person',
        },
      ],
      payrollPayments: [
        {
          id: 'w1',
          voucherDate: '2026-12-20',
          amount: '4500000',
          touchesAccount334: true,
          description: 'Chi luong tien mat',
        },
      ],
    });

    expect(result.purchaseCandidateCount).toBe(2);
    expect(result.purchaseCandidateTotal).toBe('5500001');
    expect(result.payrollCandidateCount).toBe(1);
    expect(result.payrollCandidateTotal).toBe('4500000');
    expect(result.totalCandidateCount).toBe(3);
    expect(result.totalCandidateAmount).toBe('10000001');
    expect(result.reviewLabelVi).toBe(CIT_DECREE_441_REVIEW_LABEL_VI);
  });

  it('suppresses purchase_document candidates with valid non-overdue deferred-payment contracts but never cash_voucher (#13400)', () => {
    const resActive = evaluateCitDecree441Exceptions({
      asOfDate: '2026-12-20',
      purchases: [
        {
          id: 'doc-deferred',
          sourceKind: 'purchase_document',
          transactionDate: '2026-12-15',
          amount: '7000000',
          partyId: 'hkd-1',
          partyKind: 'household_business',
          deferredContractRef: 'HD-441-01',
          deferredDueDate: '2026-12-31',
        },
        {
          id: 'voucher-cash-even-with-contract',
          sourceKind: 'cash_voucher',
          transactionDate: '2026-12-15',
          amount: '6000000',
          partyId: 'hkd-2',
          partyKind: 'household_business',
          deferredContractRef: 'HD-441-02',
          deferredDueDate: '2026-12-31',
        },
      ],
      payrollPayments: [],
    });
    expect(resActive.purchaseCandidates.map((c) => c.id)).toEqual(['voucher-cash-even-with-contract']);

    // Once due date has passed (2027-01-01), purchase_document candidate re-appears
    const resOverdue = evaluateCitDecree441Exceptions({
      asOfDate: '2027-01-01',
      purchases: [
        {
          id: 'doc-deferred',
          sourceKind: 'purchase_document',
          transactionDate: '2026-12-15',
          amount: '7000000',
          partyId: 'hkd-1',
          partyKind: 'household_business',
          deferredContractRef: 'HD-441-01',
          deferredDueDate: '2026-12-31',
        },
      ],
      payrollPayments: [],
    });
    expect(resOverdue.purchaseCandidates.map((c) => c.id)).toEqual(['doc-deferred']);

    // Same-day grouping keeps deferred 3M purchase_document in day total so unlinked 3M sibling flags same_day_total; TM is never suppressed
    const resSameDay = evaluateCitDecree441Exceptions({
      asOfDate: '2026-12-20',
      purchases: [
        {
          id: 'sd-deferred',
          sourceKind: 'purchase_document',
          transactionDate: '2026-12-15',
          amount: '3000000',
          partyId: 'hkd-3',
          partyKind: 'household_business',
          deferredContractRef: 'HD-441-SD',
          deferredDueDate: '2026-12-31',
        },
        {
          id: 'sd-unlinked',
          sourceKind: 'purchase_document',
          transactionDate: '2026-12-15',
          amount: '3000000',
          partyId: 'hkd-3',
          partyKind: 'household_business',
        },
        {
          id: 'doc-cash-tm',
          sourceKind: 'purchase_document',
          transactionDate: '2026-12-15',
          amount: '6000000',
          paymentMethod: 'TM',
          partyId: 'hkd-4',
          partyKind: 'household_business',
          deferredContractRef: 'HD-441-TM',
          deferredDueDate: '2026-12-31',
        },
      ],
      payrollPayments: [],
    });
    expect(resSameDay.purchaseCandidates.map((c) => [c.id, c.triggerReason])).toEqual([
      ['doc-cash-tm', 'single'],
      ['sd-unlinked', 'same_day_total'],
    ]);
  });
});

describe('Tax Risk Audit separation of Pair 6 (VAT) vs Pair 7 (CIT Decree 441) (#11958)', () => {
  it('emits distinct VAT and CIT Decree 441 findings with separate legal citations in 2026+ and skips Decree 441 pre-2026', () => {
    const report2026 = attachTaxRiskLegalCitations(
      evaluateTaxRiskAudit(
        baseAuditFacts({
          year: 2026,
          decree441PurchaseCandidateCount: 2,
          decree441PurchaseCandidateAmount: '5500000',
          decree441PayrollCandidateCount: 1,
          decree441PayrollCandidateAmount: '8500000',
        }),
      ),
      '2026-12-31',
    );

    const vatFinding = report2026.findings.find((f) => f.code === 'non_cash_invoice_unchecked');
    expect(vatFinding).toMatchObject({
      pair: 'cash_threshold_unusual',
      severity: 'high',
      hardBlocker: true,
      legalRefId: 'vn/nd/181-2025-nd-cp/art-26',
    });

    const citPurchase = report2026.findings.find((f) => f.code === 'cit_decree441_cash_purchase_review');
    expect(citPurchase).toMatchObject({
      pair: 'cit_deductibility_provisional',
      severity: 'medium',
      hardBlocker: false,
      count: 2,
      amount: '5500000',
      legalRefId: 'vn/nd/441-2026-nd-cp/art-1',
    });

    const citPayroll = report2026.findings.find((f) => f.code === 'cit_decree441_cash_payroll_review');
    expect(citPayroll).toMatchObject({
      pair: 'cit_deductibility_provisional',
      severity: 'medium',
      hardBlocker: false,
      count: 1,
      amount: '8500000',
      legalRefId: 'vn/nd/441-2026-nd-cp/art-1',
    });

    // Mid-year 2026 (Jan-Nov) clamps Decree 441 legal citation asOfDate to 2026-12-14 so the drawer shows effective
    const reportMid2026 = attachTaxRiskLegalCitations(
      evaluateTaxRiskAudit(
        baseAuditFacts({
          year: 2026,
          monthNumber: 6,
          decree441PurchaseCandidateCount: 1,
          decree441PurchaseCandidateAmount: '5500000',
        }),
      ),
      '2026-06-30',
    );
    expect(reportMid2026.findings.find((f) => f.code === 'cit_decree441_cash_purchase_review')).toMatchObject({
      legalRefId: 'vn/nd/441-2026-nd-cp/art-1',
      asOfDate: '2026-12-14',
    });

    // Pre-2026 does not emit Decree 441 CIT findings
    const report2025 = attachTaxRiskLegalCitations(
      evaluateTaxRiskAudit(
        baseAuditFacts({
          year: 2025,
          decree441PurchaseCandidateCount: 2,
          decree441PurchaseCandidateAmount: '5500000',
          decree441PayrollCandidateCount: 1,
          decree441PayrollCandidateAmount: '8500000',
          decree441Candidates: [
            {
              id: 'cv-2025',
              findingCode: 'cit_decree441_cash_purchase_review',
              sourceKind: 'cash_voucher',
              reference: 'PC00010',
              transactionDate: '2025-12-15',
              counterparty: 'Nguyen Van A',
              amount: '5500000',
              groupDayTotal: '5500000',
              category: 'agricultural_or_01_tndn_cash_purchase',
              triggerReason: 'single',
              legalRefId: 'vn/nd/441-2026-nd-cp/art-1',
            },
          ],
        }),
      ),
      '2025-12-31',
    );
    expect(report2025.findings.find((f) => f.code === 'cit_decree441_cash_purchase_review')).toBeUndefined();
    expect(report2025.findings.find((f) => f.code === 'cit_decree441_cash_payroll_review')).toBeUndefined();
    expect(report2025.decree441Candidates).toBeUndefined();
    expect(report2025.decree441Scan).toBeUndefined();

    // 2026+ propagates per-candidate metadata onto TaxRiskAuditReport for checklist drawer and CSV export (#12020)
    const reportWithCandidates = evaluateTaxRiskAudit(
      baseAuditFacts({
        year: 2026,
        decree441PurchaseCandidateCount: 1,
        decree441PurchaseCandidateAmount: '5500000',
        decree441Truncated: true,
        decree441Candidates: [
          {
            id: 'cv-2026-1',
            findingCode: 'cit_decree441_cash_purchase_review',
            sourceKind: 'cash_voucher',
            reference: 'PC00001',
            transactionDate: '2026-12-15',
            counterparty: 'Nguyen Van Nong Dan',
            amount: '5500000',
            groupDayTotal: '5500000',
            category: 'agricultural_or_01_tndn_cash_purchase',
            triggerReason: 'single',
            legalRefId: 'vn/nd/441-2026-nd-cp/art-1',
          },
        ],
      }),
    );
    expect(reportWithCandidates.decree441Candidates).toHaveLength(1);
    expect(reportWithCandidates.decree441Candidates?.[0]?.reference).toBe('PC00001');
    expect(reportWithCandidates.decree441Truncated).toBe(true);

    // Boundary tests for DECREE_441_SCAN_CAP (1,000 exact vs 1,001 truncated)
    const exactCapRows = Array.from({ length: DECREE_441_SCAN_CAP }, (_, i) => i + 1);
    const exactSlice = sliceDecree441ScanRows(exactCapRows);
    expect(exactSlice.truncated).toBe(false);
    expect(exactSlice.rows).toHaveLength(DECREE_441_SCAN_CAP);

    const overCapRows = Array.from({ length: DECREE_441_SCAN_CAP + 1 }, (_, i) => i + 1);
    const overSlice = sliceDecree441ScanRows(overCapRows);
    expect(overSlice.truncated).toBe(true);
    expect(overSlice.rows).toHaveLength(DECREE_441_SCAN_CAP);
    expect(overSlice.rows[overSlice.rows.length - 1]).toBe(DECREE_441_SCAN_CAP);
  });

  it('surfaces explicit decree441Scan truncation metadata when scan cap is reached in 2026+ and omits it pre-2026 or for households (#12060)', () => {
    const truncatedReport = evaluateTaxRiskAudit(
      baseAuditFacts({
        year: 2026,
        decree441PurchaseCandidateCount: 1,
        decree441PurchaseCandidateAmount: '6000000',
        decree441VouchersScanned: 10000,
        decree441PurchaseDocumentsScanned: 150,
        decree441VouchersTruncated: true,
        decree441PurchaseDocumentsTruncated: false,
        decree441ScanTruncated: true,
      }),
    );
    expect(truncatedReport.decree441Truncated).toBe(true);
    expect(truncatedReport.decree441Scan).toEqual({
      vouchersScanned: 10000,
      purchaseDocumentsScanned: 150,
      vouchersTruncated: true,
      purchaseDocumentsTruncated: false,
      truncated: true,
    });

    // Mixed truncation flags stay consistent between decree441Truncated and decree441Scan.truncated
    const mixedFlagReport = evaluateTaxRiskAudit(
      baseAuditFacts({
        year: 2026,
        decree441VouchersScanned: 10000,
        decree441PurchaseDocumentsScanned: 50,
        decree441VouchersTruncated: true,
        decree441PurchaseDocumentsTruncated: false,
        decree441ScanTruncated: false,
      }),
    );
    expect(mixedFlagReport.decree441Truncated).toBe(true);
    expect(mixedFlagReport.decree441Scan?.truncated).toBe(true);

    const householdReport = evaluateTaxRiskAudit(
      baseAuditFacts({
        applicable: false,
        year: 2026,
        decree441ScanTruncated: true,
      }),
    );
    expect(householdReport.decree441Scan).toBeUndefined();
  });
});

describe('Decree 441 AP cash voucher dedup scoping and keyset pagination (#12060)', () => {
  it('never lets a Day 20 unpaid purchase document swallow a Day 5 Dr 331 cash voucher settling prior-month AP', () => {
    const resolved = resolveCitDecree441VoucherPurchaseAmounts({
      flaggedDocs: [
        {
          documentId: 'doc-day-20',
          partyId: 'supplier-a',
          invoiceDate: '2026-12-20',
          apDedupBudget: '6000000',
        },
      ],
      vouchers: [
        {
          voucherId: 'cv-day-05-prior-ap',
          voucherDate: '2026-12-05',
          partyId: 'supplier-a',
          debitPurchaseAmount: '0',
          debit331Amount: '6000000',
        },
      ],
    });

    expect(resolved.get('cv-day-05-prior-ap')).toBe('6000000');

    const evaluated = evaluateCitDecree441Exceptions({
      purchases: [
        {
          id: 'doc-day-20',
          sourceKind: 'purchase_document',
          transactionDate: '2026-12-20',
          amount: '6000000',
          paymentMethod: 'TM',
          partyId: 'supplier-a',
          partyKind: 'person',
        },
        {
          id: 'cv-day-05-prior-ap',
          sourceKind: 'cash_voucher',
          transactionDate: '2026-12-05',
          amount: resolved.get('cv-day-05-prior-ap') ?? '0',
          partyId: 'supplier-a',
          partyKind: 'person',
        },
      ],
      payrollPayments: [],
    });

    expect(evaluated.purchaseCandidateCount).toBe(2);
    expect(evaluated.purchaseCandidateTotal).toBe('12000000');
  });

  it('deduplicates same-day or later unlinked Dr 331 vouchers against eligible earlier flagged docs, while preserving uncovered remainders', () => {
    const resolved = resolveCitDecree441VoucherPurchaseAmounts({
      flaggedDocs: [
        {
          documentId: 'doc-day-20',
          partyId: 'supplier-b',
          invoiceDate: '2026-12-20',
          apDedupBudget: '6000000',
        },
      ],
      vouchers: [
        {
          voucherId: 'cv-day-20-same-doc',
          voucherDate: '2026-12-20',
          partyId: 'supplier-b',
          debitPurchaseAmount: '0',
          debit331Amount: '6000000',
        },
        {
          voucherId: 'cv-day-22-extra',
          voucherDate: '2026-12-22',
          partyId: 'supplier-b',
          debitPurchaseAmount: '0',
          debit331Amount: '5500000',
        },
      ],
    });

    expect(resolved.has('cv-day-20-same-doc')).toBe(false);
    expect(resolved.get('cv-day-22-extra')).toBe('5500000');
  });

  it('honors explicit settlement links first so prior-month invoiceAllocations never consume an earlier same-month flagged doc', () => {
    const priorLinks = extractCitDecree441SettlementLinks({
      invoiceAllocations: [{ documentId: 'doc-nov-prior', amount: '6000000' }],
    });
    const sameMonthLinks = extractCitDecree441SettlementLinks({
      invoiceAllocations: [{ documentId: 'doc-dec-02', amount: '6000000' }],
    });

    // Case 1: Voucher explicitly settles prior-month doc -> earlier Dec 2 unpaid doc stays untouched.
    const priorResolved = resolveCitDecree441VoucherPurchaseAmounts({
      flaggedDocs: [
        {
          documentId: 'doc-dec-02',
          partyId: 'supplier-c',
          invoiceDate: '2026-12-02',
          apDedupBudget: '6000000',
        },
      ],
      vouchers: [
        {
          voucherId: 'cv-dec-05-linked-nov',
          voucherDate: '2026-12-05',
          partyId: 'supplier-c',
          debitPurchaseAmount: '0',
          debit331Amount: '6000000',
          settlementLinks: priorLinks,
        },
      ],
    });
    expect(priorResolved.get('cv-dec-05-linked-nov')).toBe('6000000');

    // Case 2: Later voucher explicitly linked to Dec 2 doc claims Dec 2 in Pass 1 so earlier unlinked Dec 5 voucher is NOT swallowed.
    const twoPassResolved = resolveCitDecree441VoucherPurchaseAmounts({
      flaggedDocs: [
        {
          documentId: 'doc-dec-02',
          partyId: 'supplier-c',
          invoiceDate: '2026-12-02',
          apDedupBudget: '6000000',
        },
      ],
      vouchers: [
        {
          voucherId: 'cv-dec-05-unlinked',
          voucherDate: '2026-12-05',
          partyId: 'supplier-c',
          debitPurchaseAmount: '0',
          debit331Amount: '6000000',
        },
        {
          voucherId: 'cv-dec-10-linked-dec-02',
          voucherDate: '2026-12-10',
          partyId: 'supplier-c',
          debitPurchaseAmount: '0',
          debit331Amount: '6000000',
          settlementLinks: sameMonthLinks,
        },
      ],
    });
    expect(twoPassResolved.has('cv-dec-10-linked-dec-02')).toBe(false);
    expect(twoPassResolved.get('cv-dec-05-unlinked')).toBe('6000000');
  });

  it('ignores zero-budget direct-cash documents, respects late postingDate, normalizes partyId casing, and combines direct + uncovered 331 debits', () => {
    const resolved = resolveCitDecree441VoucherPurchaseAmounts({
      flaggedDocs: [
        {
          documentId: 'doc-direct-cash-no-331',
          partyId: 'supplier-d',
          invoiceDate: '2026-12-01',
          apDedupBudget: '0',
        },
        {
          // Invoice dated Dec 2 but posted on Dec 10: must NOT swallow a Dec 5 cash voucher settling prior AP.
          documentId: 'doc-late-posted',
          partyId: 'SUPPLIER-E',
          invoiceDate: '2026-12-02',
          postingDate: '2026-12-10',
          apDedupBudget: '6000000',
        },
      ],
      vouchers: [
        {
          voucherId: 'cv-mixed',
          voucherDate: '2026-12-05',
          partyId: 'supplier-d',
          debitPurchaseAmount: '2000000',
          debit331Amount: '3500000',
        },
        {
          voucherId: 'cv-before-late-posting',
          voucherDate: '2026-12-05',
          partyId: 'supplier-e',
          debitPurchaseAmount: '0',
          debit331Amount: '6000000',
        },
        {
          voucherId: 'cv-on-late-posting',
          voucherDate: '2026-12-10',
          partyId: 'supplier-e',
          debitPurchaseAmount: '0',
          debit331Amount: '6000000',
        },
      ],
    });
    expect(resolved.get('cv-mixed')).toBe('5500000');
    expect(resolved.get('cv-before-late-posting')).toBe('6000000');
    expect(resolved.has('cv-on-late-posting')).toBe(false);

    // Explicit document_id link still deduplicates even if the document's JE was later revised (postingDate > voucherDate)
    // and numeric JSON amounts are parsed safely.
    const revisedLinks = extractCitDecree441SettlementLinks({
      invoiceAllocations: [{ documentId: 'doc-revised', amount: 6000000 }],
    });
    const revisedResolved = resolveCitDecree441VoucherPurchaseAmounts({
      flaggedDocs: [
        {
          documentId: 'doc-revised',
          partyId: 'supplier-f',
          invoiceDate: '2026-12-02',
          postingDate: '2026-12-10',
          apDedupBudget: '6000000',
        },
      ],
      vouchers: [
        {
          voucherId: 'cv-explicit-before-revision',
          voucherDate: '2026-12-05',
          partyId: 'supplier-f',
          debitPurchaseAmount: '0',
          debit331Amount: '6000000',
          settlementLinks: revisedLinks,
        },
      ],
    });
    expect(revisedResolved.has('cv-explicit-before-revision')).toBe(false);
  });

  it('paginates cleanly beyond 1,000 rows without truncation and flags exact hardCap overflow', async () => {
    const dataset = Array.from({ length: 1205 }, (_, i) => ({
      date: `2026-12-${String((i % 28) + 1).padStart(2, '0')}`,
      id: `row-${String(i + 1).padStart(5, '0')}`,
    })).sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));

    const fetchFromDataset = async (cursor: { date: string; id: string } | null, limit: number) => {
      const startIdx =
        cursor === null
          ? 0
          : dataset.findIndex(
              (r) => r.date > cursor.date || (r.date === cursor.date && r.id > cursor.id),
            );
      if (startIdx < 0) return [];
      return dataset.slice(startIdx, startIdx + limit);
    };

    // >1,000 rows with hardCap 10,000: scans all 1,205 rows across 2 pages with truncated=false
    const fullScan = await scanPaginatedDecree441Rows({
      pageSize: 1000,
      hardCap: 10000,
      fetchPage: fetchFromDataset,
      cursorOf: (row) => row,
    });
    expect(fullScan.rows).toHaveLength(1205);
    expect(fullScan.truncated).toBe(false);

    // Exact hardCap match (1,205 === hardCap): truncated=false
    const exactCap = await scanPaginatedDecree441Rows({
      pageSize: 500,
      hardCap: 1205,
      fetchPage: fetchFromDataset,
      cursorOf: (row) => row,
    });
    expect(exactCap.rows).toHaveLength(1205);
    expect(exactCap.truncated).toBe(false);

    // Overflow past hardCap (1,205 > hardCap 1,000): stops at 1,000 and sets truncated=true
    const capped = await scanPaginatedDecree441Rows({
      pageSize: 400,
      hardCap: 1000,
      fetchPage: fetchFromDataset,
      cursorOf: (row) => row,
    });
    expect(capped.rows).toHaveLength(1000);
    expect(capped.truncated).toBe(true);
  });
});
