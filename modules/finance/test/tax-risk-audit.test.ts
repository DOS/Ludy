// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 64a (issue #7911): deterministic 6-Pair Cross-Audit, Tax Risk Score
// engine, dated 5M/20M cash-voucher threshold helper, and Managerial P&L by channel/SKU/customer.
import { describe, expect, it } from 'vitest';
import { money } from '@ludy/l10n-vn';
import {
  MANAGERIAL_PNL_OPERATING_CONTRIBUTION_LABEL,
  buildManagerialPnl,
  classifyTaxRiskBand,
  computeTaxRiskScore,
  evaluateTaxRiskAudit,
  findCashVouchersAboveThreshold,
  scoreTaxRiskFindings,
  summarizeManagerialPnlLines,
  type TaxRiskAuditFacts,
  type TaxRiskFinding,
} from '../src/domain/tax-risk-audit.ts';

function cleanFacts(overrides: Partial<TaxRiskAuditFacts> = {}): TaxRiskAuditFacts {
  return {
    month: '2026-10',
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
      unresolvedNonCashInvoices: 0,
      unresolvedNonCashVatAtRisk: '0',
      cashVouchersAboveThreshold: 0,
      cashVouchersAboveThresholdTotal: '0',
      unreviewedDuplicateInvoices: 0,
      unreviewedControlManual: 0,
      unreviewedAmountOutliers: 0,
      unreviewedNewAccounts: 0,
      unreviewedOffDay: 0,
    },
    pair7CitDeductibilityProvisional: {
      applicable: true,
      year: 2026,
      monthNumber: 10,
      today: '2026-10-31',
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
    },
    ...overrides,
  };
}

describe('VAT-cut transition findings in the audit (#14427)', () => {
  const none = { count: 0, total: '0', invoices: [] };
  const spike = { lateCount: 7, lateValue: '150000000', baselineMonths: 3, baselineCount: '5', baselineValue: '50000000' };

  it('adds a late spike to the invoice pair as a low finding that blocks nothing', () => {
    const report = evaluateTaxRiskAudit(
      cleanFacts({
        vatCutTransition: { window: { stage: 'before', endDate: '2026-12-31' }, spike, rateAfterEnd: none, timing: none, missingEvidence: none, truncated: false },
      }),
    );
    expect(report.findings).toEqual([expect.objectContaining({ pair: 'invoices_vat', code: 'vat_cut_late_spike', severity: 'low', hardBlocker: false, count: 7, amount: '150000000' })]);
    expect(report.riskBand).toBe('low_risk');
    expect(report.vatCutTransition).toMatchObject({ stage: 'before', endDate: '2026-12-31', spike, truncated: false });
  });

  it('leaves the block out of an ordinary month and of a later month with nothing to check', () => {
    expect(evaluateTaxRiskAudit(cleanFacts()).vatCutTransition).toBeUndefined();
    const later = { window: { stage: 'later' as const, endDate: '2026-12-31' }, spike: null, rateAfterEnd: none, timing: none, missingEvidence: none, truncated: false };
    expect(evaluateTaxRiskAudit(cleanFacts({ vatCutTransition: later })).vatCutTransition).toBeUndefined();
  });
});

describe('Tax Risk Score formula and mutually exclusive risk bands (#7911)', () => {
  it('computes deterministic score with per-severity caps and floor at 0', () => {
    expect(computeTaxRiskScore({ high: 0, medium: 0, low: 0 })).toBe(100);
    expect(computeTaxRiskScore({ high: 1, medium: 0, low: 0 })).toBe(80);
    expect(computeTaxRiskScore({ high: 2, medium: 3, low: 4 })).toBe(41);
    // High cap 80 (4*20), medium cap 25 (5*5), low cap 10 (10*1) => floored at 0.
    expect(computeTaxRiskScore({ high: 10, medium: 20, low: 50 })).toBe(0);
    // High=0, medium=10 (capped at 25), low=20 (capped at 10) => 100 - 25 - 10 = 65.
    expect(computeTaxRiskScore({ high: 0, medium: 10, low: 20 })).toBe(65);
  });

  it('evaluates high_risk strictly BEFORE needs_review including high === 1 && score < 60', () => {
    // Critical overlap boundary: high === 1 AND score < 60 MUST classify as high_risk.
    expect(classifyTaxRiskBand({ high: 1, score: 59 })).toBe('high_risk');
    expect(classifyTaxRiskBand({ high: 1, score: 45 })).toBe('high_risk');
    // high === 1 with score >= 60 classifies as needs_review.
    expect(classifyTaxRiskBand({ high: 1, score: 60 })).toBe('needs_review');
    expect(classifyTaxRiskBand({ high: 1, score: 80 })).toBe('needs_review');
    // high >= 2 always classifies as high_risk regardless of score.
    expect(classifyTaxRiskBand({ high: 2, score: 60 })).toBe('high_risk');
    expect(classifyTaxRiskBand({ high: 2, score: 85 })).toBe('high_risk');
    // high === 0 boundaries: < 60 -> high_risk, 60..84 -> needs_review, >= 85 -> low_risk.
    expect(classifyTaxRiskBand({ high: 0, score: 59 })).toBe('high_risk');
    expect(classifyTaxRiskBand({ high: 0, score: 60 })).toBe('needs_review');
    expect(classifyTaxRiskBand({ high: 0, score: 84 })).toBe('needs_review');
    expect(classifyTaxRiskBand({ high: 0, score: 85 })).toBe('low_risk');
    expect(classifyTaxRiskBand({ high: 0, score: 100 })).toBe('low_risk');
  });

  it('scores findings end-to-end with high === 1 && score < 60 producing high_risk', () => {
    // 1 high (-20), 5 medium (-25), 0 low => score 55 < 60 => high_risk.
    const findings: TaxRiskFinding[] = [
      { pair: 'vat_ledger', code: 'input_vat_133_mismatch', severity: 'high', hardBlocker: true, count: 1, amount: '500000' },
      { pair: 'invoices_vat', code: 'sales_number_gaps', severity: 'medium', hardBlocker: false, count: 1, amount: null },
      { pair: 'invoices_vat', code: 'vat_rate_split_estimate', severity: 'medium', hardBlocker: false, count: 1, amount: null },
      { pair: 'bank_cash_arap', code: 'unbooked_bank_lines', severity: 'medium', hardBlocker: false, count: 2, amount: null },
      { pair: 'bank_cash_arap', code: 'unallocated_ar_ap_lines', severity: 'medium', hardBlocker: false, count: 1, amount: null },
      { pair: 'payroll_ledger', code: 'payroll_pending_proposals', severity: 'medium', hardBlocker: false, count: 1, amount: null },
    ];
    const scored = scoreTaxRiskFindings(findings);
    expect(scored.score).toBe(55);
    expect(scored.riskBand).toBe('high_risk');
    expect(scored.counts).toEqual({ high: 1, medium: 5, low: 0, hardBlockers: 1 });
  });
});

describe('6-Pair Cross-Audit evaluator (#7911)', () => {
  it('returns score 100, low_risk, and not_applicable stock pair on a clean month', () => {
    const report = evaluateTaxRiskAudit(cleanFacts());
    expect(report.score).toBe(100);
    expect(report.riskBand).toBe('low_risk');
    expect(report.counts).toEqual({ high: 0, medium: 0, low: 0, hardBlockers: 0 });
    expect(report.pairs).toHaveLength(7);
    expect(report.pairs.find((p) => p.key === 'stock_ledger')?.status).toBe('not_applicable');
    expect(report.pairs.filter((p) => p.key !== 'stock_ledger').every((p) => p.status === 'clean')).toBe(true);
    expect(report.hasData).toBe(true);
  });

  it('returns no_data with score 0, empty findings, and all 7 pairs not_applicable when hasData is false', () => {
    const report = evaluateTaxRiskAudit(
      cleanFacts({
        hasData: false,
        pair1InvoicesVat: {
          portalListUploaded: false,
          missingPortalCount: 0,
          amountMismatchCount: 0,
          supplementarySalesCount: 0,
          salesNumberGapCount: 0,
          rateSplitWarningCount: 0,
        },
      }),
    );
    expect(report.hasData).toBe(false);
    expect(report.score).toBe(0);
    expect(report.riskBand).toBe('no_data');
    expect(report.findings).toEqual([]);
    expect(report.counts).toEqual({ high: 0, medium: 0, low: 0, hardBlockers: 0 });
    expect(report.pairs).toHaveLength(7);
    expect(report.pairs.every((p) => p.status === 'not_applicable' && p.highestSeverity === null && p.findings.length === 0)).toBe(true);

    // Defensive invariant: even if hasData is mistakenly false, any hard blocker is still evaluated.
    const blockerGuard = evaluateTaxRiskAudit(
      cleanFacts({
        hasData: false,
        pair3BankCashArAp: {
          bankMismatchCount: 1,
          bankMismatchTotal: '1500000',
          negativeCashDays: 0,
          balanceBreakCount: 0,
          unbookedBankLines: 0,
          duplicateLineCount: 0,
          unallocatedArApLines: 0,
          openStaffAdvances: 0,
          manualBankVoucherCount: 0,
        },
      }),
    );
    expect(blockerGuard.riskBand).not.toBe('no_data');
    expect(blockerGuard.counts.hardBlockers).toBe(1);
    expect(blockerGuard.findings.some((f) => f.code === 'bank_112_balance_mismatch')).toBe(true);
  });

  it('evaluates Pair 1 (Invoices <-> VAT Return) severities accurately', () => {
    const report = evaluateTaxRiskAudit(
      cleanFacts({
        pair1InvoicesVat: {
          portalListUploaded: false,
          missingPortalCount: 2,
          amountMismatchCount: 1,
          supplementarySalesCount: 1,
          salesNumberGapCount: 3,
          rateSplitWarningCount: 2,
        },
      }),
    );
    const p1 = report.pairs.find((p) => p.key === 'invoices_vat');
    expect(p1?.status).toBe('finding');
    expect(p1?.highestSeverity).toBe('high');
    expect(p1?.findings.map((f) => f.code)).toEqual([
      'portal_invoice_mismatch',
      'unfiled_supplementary_sales',
      'sales_number_gaps',
      'vat_rate_split_estimate',
      'portal_list_not_uploaded',
    ]);
    expect(report.counts).toEqual({ high: 2, medium: 2, low: 1, hardBlockers: 2 });
    expect(report.score).toBe(49);
    expect(report.riskBand).toBe('high_risk');
  });

  it('evaluates Pair 2 (VAT Return <-> 133/3331 Ledger) high vs explained medium', () => {
    const unexplained = evaluateTaxRiskAudit(
      cleanFacts({
        pair2VatLedger: {
          inputDifference: '-1500000.50',
          outputDifference: '0',
          explainedByMarketplaceOrOpening: false,
        },
      }),
    );
    expect(unexplained.counts).toEqual({ high: 1, medium: 0, low: 0, hardBlockers: 1 });
    expect(unexplained.findings[0]?.amount).toBe('1500000.5');
    expect(unexplained.riskBand).toBe('needs_review');

    const explained = evaluateTaxRiskAudit(
      cleanFacts({
        pair2VatLedger: {
          inputDifference: '0',
          outputDifference: '2400000',
          explainedByMarketplaceOrOpening: true,
        },
      }),
    );
    expect(explained.counts).toEqual({ high: 0, medium: 1, low: 0, hardBlockers: 0 });
    expect(explained.score).toBe(95);
    expect(explained.riskBand).toBe('low_risk');
  });

  it('evaluates Pair 3 (Bank <-> Cash/AR/AP) high, medium, and low findings', () => {
    const report = evaluateTaxRiskAudit(
      cleanFacts({
        pair3BankCashArAp: {
          bankMismatchCount: 1,
          bankMismatchTotal: '750000',
          negativeCashDays: 2,
          balanceBreakCount: 1,
          unbookedBankLines: 4,
          duplicateLineCount: 1,
          unallocatedArApLines: 3,
          openStaffAdvances: 2,
          manualBankVoucherCount: 5,
        },
      }),
    );
    const p3 = report.pairs.find((p) => p.key === 'bank_cash_arap');
    expect(p3?.findings.map((f) => f.code)).toEqual([
      'bank_112_balance_mismatch',
      'negative_cash_111_days',
      'bank_statement_balance_break',
      'unbooked_bank_lines',
      'duplicate_bank_lines',
      'unallocated_ar_ap_lines',
      'open_staff_advances_141',
      'manual_bank_112_vouchers',
    ]);
    expect(report.counts).toEqual({ high: 3, medium: 3, low: 2, hardBlockers: 3 });
    expect(report.score).toBe(23);
    expect(report.riskBand).toBe('high_risk');
  });

  it('evaluates Pair 4 (Payroll <-> 334/338 Ledger) debit overpayments vs credit payables', () => {
    const overpayment = evaluateTaxRiskAudit(
      cleanFacts({
        pair4PayrollLedger: {
          account334NetDebit: '3200000',
          account338NetDebit: '500000',
          reversedUnreplacedPayrollRuns: 1,
          pendingPayrollProposals: 1,
        },
      }),
    );
    expect(overpayment.counts).toEqual({ high: 3, medium: 1, low: 0, hardBlockers: 3 });
    expect(overpayment.riskBand).toBe('high_risk');

    const normalPayables = evaluateTaxRiskAudit(
      cleanFacts({
        pair4PayrollLedger: {
          account334NetDebit: '-45000000',
          account338NetDebit: '-12000000',
          reversedUnreplacedPayrollRuns: 0,
          pendingPayrollProposals: 0,
        },
      }),
    );
    const p4 = normalPayables.pairs.find((p) => p.key === 'payroll_ledger');
    expect(p4?.findings.map((f) => ({ code: f.code, severity: f.severity, amount: f.amount }))).toEqual([
      { code: 'payroll_334_unpaid_balance', severity: 'medium', amount: '45000000' },
      { code: 'payroll_338_outstanding_payable', severity: 'low', amount: '12000000' },
    ]);
    expect(normalPayables.score).toBe(94);
    expect(normalPayables.riskBand).toBe('low_risk');
  });

  it('evaluates Pair 5 (Stock Sub-Ledger <-> 156/632 Ledger) and 1381 shortage', () => {
    const report = evaluateTaxRiskAudit(
      cleanFacts({
        regime: 'tt99',
        pair5StockLedger: {
          hasStockActivity: true,
          stockCloseOpen: true,
          stockPeriodClosed: true,
          negativeClosingItems: 2,
          inventory156Difference: '1250000',
          waitingShortage1381Applies: true,
          waitingShortage1381Balance: '800000',
          cogs632Difference: '-300000',
        },
      }),
    );
    const p5 = report.pairs.find((p) => p.key === 'stock_ledger');
    expect(p5?.status).toBe('finding');
    expect(p5?.findings.map((f) => f.code)).toEqual([
      'stock_close_open',
      'stock_negative_closing',
      'stock_156_ledger_mismatch',
      'stock_1381_waiting_shortage',
      'stock_632_cogs_variance',
    ]);
    expect(report.counts).toEqual({ high: 3, medium: 2, low: 0, hardBlockers: 3 });
  });

  it('evaluates Pair 6 (Cash Vouchers >= Threshold & Unusual Entries)', () => {
    const report = evaluateTaxRiskAudit(
      cleanFacts({
        pair6CashThresholdUnusual: {
          unresolvedNonCashInvoices: 1,
          unresolvedNonCashVatAtRisk: '1000000',
          cashVouchersAboveThreshold: 2,
          cashVouchersAboveThresholdTotal: '12000000',
          unreviewedDuplicateInvoices: 1,
          unreviewedControlManual: 1,
          unreviewedAmountOutliers: 2,
          unreviewedNewAccounts: 1,
          unreviewedOffDay: 3,
        },
      }),
    );
    const p6 = report.pairs.find((p) => p.key === 'cash_threshold_unusual');
    expect(p6?.findings.map((f) => f.code)).toEqual([
      'non_cash_invoice_unchecked',
      'cash_voucher_above_threshold',
      'unusual_duplicate_invoice',
      'unusual_control_manual',
      'unusual_amount_outlier',
      'unusual_new_account',
      'unusual_off_day',
    ]);
    expect(report.counts).toEqual({ high: 4, medium: 2, low: 1, hardBlockers: 3 });
    expect(report.score).toBe(9);
    expect(report.riskBand).toBe('high_risk');
  });
});

describe('Dated 5M / 20M VND cash-voucher threshold helper (#7911)', () => {
  it('enforces 20M before 2025-07-01 and 5M from 2025-07-01 including same-day same-party sums', () => {
    const flagged = findCashVouchersAboveThreshold([
      // Before 2025-07-01: 20M threshold
      { id: 'v-pre-ok', voucherDate: '2025-06-30', amount: '19999999', partyId: 'p1' },
      { id: 'v-pre-single', voucherDate: '2025-06-30', amount: '20000000', partyId: 'p2' },
      { id: 'v-pre-sum-1', voucherDate: '2025-06-30', amount: '12000000', partyId: 'p3' },
      { id: 'v-pre-sum-2', voucherDate: '2025-06-30', amount: '8000000', partyId: 'p3' },
      // From 2025-07-01: 5M threshold
      { id: 'v-post-ok', voucherDate: '2025-07-01', amount: '4999999', partyId: 'p4' },
      { id: 'v-post-single', voucherDate: '2025-07-01', amount: '5000000', partyId: 'p5' },
      { id: 'v-post-sum-1', voucherDate: '2025-07-01', amount: '2500000', partyId: 'p6' },
      { id: 'v-post-sum-2', voucherDate: '2025-07-01', amount: '2500000', partyId: 'p6' },
      // Different days for same party do not aggregate
      { id: 'v-diff-day-1', voucherDate: '2025-07-02', amount: '3000000', partyId: 'p7' },
      { id: 'v-diff-day-2', voucherDate: '2025-07-03', amount: '3000000', partyId: 'p7' },
    ]);

    expect(flagged.has('v-pre-ok')).toBe(false);
    expect(flagged.get('v-pre-single')).toBe('single');
    expect(flagged.get('v-pre-sum-1')).toBe('same_day_total');
    expect(flagged.get('v-pre-sum-2')).toBe('same_day_total');
    expect(flagged.has('v-post-ok')).toBe(false);
    expect(flagged.get('v-post-single')).toBe('single');
    expect(flagged.get('v-post-sum-1')).toBe('same_day_total');
    expect(flagged.get('v-post-sum-2')).toBe('same_day_total');
    expect(flagged.has('v-diff-day-1')).toBe(false);
    expect(flagged.has('v-diff-day-2')).toBe(false);
  });
});

describe('Managerial P&L aggregator (TT133, TT99, breakdowns, reconciliation, precision) (#7911)', () => {
  it('computes TT133 Managerial P&L and labels Operating Contribution as before 515/635', () => {
    const summary = summarizeManagerialPnlLines('tt133', [
      { accountCode: '5111', debit: '5000000', credit: '105000000' },
      { accountCode: '632', debit: '60000000', credit: '0' },
      { accountCode: '6421', debit: '12000000', credit: '0' },
      { accountCode: '6422', debit: '8000000', credit: '0' },
      // Financial income (515) and expense (635) MUST NOT affect Operating Contribution.
      { accountCode: '515', debit: '0', credit: '50000000' },
      { accountCode: '635', debit: '30000000', credit: '0' },
    ]);

    expect(summary).toEqual({
      grossRevenue: '105000000',
      revenueDeductions: '5000000',
      netRevenue: '100000000',
      cogs: '60000000',
      grossProfit: '40000000',
      grossMarginPct: '40.00',
      sellingExpenses: '12000000',
      adminExpenses: '8000000',
      operatingExpenses: '20000000',
      operatingContribution: '20000000',
      operatingContributionLabel: MANAGERIAL_PNL_OPERATING_CONTRIBUTION_LABEL,
      operatingContributionMarginPct: '20.00',
    });
    expect(summary.operatingContributionLabel).toContain('before financial income 515 / expense 635');
  });

  it('computes TT99 Managerial P&L using 521/641/642 and avoids double-counting 511/521 closing entries', () => {
    const summary = summarizeManagerialPnlLines('tt99', [
      { accountCode: '5111', debit: '0', credit: '200000000', entryTouches521: false },
      // Direct deduction on 511 without 521
      { accountCode: '5111', debit: '4000000', credit: '0', entryTouches521: false },
      // Deduction booked on 521
      { accountCode: '5211', debit: '6000000', credit: '0', entryTouches521: true },
      // Period-end closing Dr 511 / Cr 521 MUST be skipped on 511 debit so 6M is not counted twice.
      { accountCode: '5111', debit: '6000000', credit: '0', entryTouches521: true },
      { accountCode: '5211', debit: '0', credit: '6000000', entryTouches521: true },
      { accountCode: '632', debit: '114000000', credit: '0' },
      { accountCode: '641', debit: '19000000', credit: '0' },
      { accountCode: '642', debit: '15000000', credit: '0' },
    ]);

    expect(summary.grossRevenue).toBe('200000000');
    expect(summary.revenueDeductions).toBe('10000000');
    expect(summary.netRevenue).toBe('190000000');
    expect(summary.cogs).toBe('114000000');
    expect(summary.grossProfit).toBe('76000000');
    expect(summary.grossMarginPct).toBe('40.00');
    expect(summary.sellingExpenses).toBe('19000000');
    expect(summary.adminExpenses).toBe('15000000');
    expect(summary.operatingExpenses).toBe('34000000');
    expect(summary.operatingContribution).toBe('42000000');
  });

  it('reconciles channel, top-SKU, and top-customer (duplicate_of folded) breakdowns 100% via unattributed rows', () => {
    const report = buildManagerialPnl({
      month: '2026-10',
      legalEntityId: '00000000-0000-4000-8000-000000000001',
      regime: 'tt133',
      topLimit: 2,
      lines: [
        { accountCode: '5111', debit: '0', credit: '100000000' },
        { accountCode: '632', debit: '60000000', credit: '0' },
        { accountCode: '6421', debit: '10000000', credit: '0' },
        { accountCode: '6422', debit: '5000000', credit: '0' },
      ],
      previousLines: [
        { accountCode: '5111', debit: '0', credit: '80000000' },
        { accountCode: '632', debit: '52000000', credit: '0' },
        { accountCode: '6421', debit: '8000000', credit: '0' },
        { accountCode: '6422', debit: '4000000', credit: '0' },
      ],
      channels: [
        { channel: 'shopee', netRevenue: '40000000', cogs: '24000000', platformFees: '4000000' },
        { channel: 'tiktok', netRevenue: '25000000', cogs: '15000000', platformFees: '2500000' },
        { channel: 'lazada', netRevenue: '10000000', cogs: '6000000', platformFees: '1000000' },
        { channel: 'direct', netRevenue: '20000000', cogs: '12000000', platformFees: '0' },
      ],
      skus: [
        { itemId: 'i1', skuCode: 'SKU-A', itemName: 'Product A', netRevenue: '50000000', cogs: '30000000' },
        { itemId: 'i2', skuCode: 'SKU-B', itemName: 'Product B', netRevenue: '30000000', cogs: '18000000' },
        { itemId: 'i3', skuCode: 'SKU-C', itemName: 'Product C', netRevenue: '12000000', cogs: '7000000' },
      ],
      customers: [
        { partyId: 'c1', customerName: 'Acme Corp', netRevenue: '30000000', cogs: '18000000' },
        // Duplicate party folded into c1 => total 45M revenue, 27M COGS.
        { partyId: 'c1-dup', duplicateOf: 'c1', customerName: 'Acme Corp (dup)', netRevenue: '15000000', cogs: '9000000' },
        { partyId: 'c2', customerName: 'Beta LLC', netRevenue: '25000000', cogs: '15000000' },
        { partyId: 'c3', customerName: 'Gamma Co', netRevenue: '10000000', cogs: '6000000' },
      ],
    });

    // Verify 100% reconciliation across channels (95M attributed + 5M unattributed = 100M).
    const sumField = (rows: ReadonlyArray<{ netRevenue: string; cogs: string; grossProfit: string }>) => ({
      rev: rows.reduce((acc, r) => acc.plus(money(r.netRevenue)), money(0)).toFixed(),
      cogs: rows.reduce((acc, r) => acc.plus(money(r.cogs)), money(0)).toFixed(),
      gp: rows.reduce((acc, r) => acc.plus(money(r.grossProfit)), money(0)).toFixed(),
    });

    expect(sumField(report.byChannel)).toEqual({ rev: '100000000', cogs: '60000000', gp: '40000000' });
    expect(report.byChannel.find((r) => r.channel === 'shopee')?.contributionAfterFees).toBe('12000000');
    expect(report.byChannel.find((r) => r.channel === 'unattributed')?.netRevenue).toBe('5000000');

    // Verify SKU topLimit=2 => i1, i2, other_items (i3: 12M), unattributed (8M) => 100M.
    expect(report.bySku.map((r) => r.kind)).toEqual(['item', 'item', 'other_items', 'unattributed']);
    expect(sumField(report.bySku)).toEqual({ rev: '100000000', cogs: '60000000', gp: '40000000' });

    // Verify Customer duplicate_of folding: c1 has 45M, c2 has 25M, other_customers (c3: 10M), unattributed (20M) => 100M.
    expect(report.byCustomer.map((r) => ({ partyId: r.partyId, kind: r.kind, netRevenue: r.netRevenue }))).toEqual([
      { partyId: 'c1', kind: 'customer', netRevenue: '45000000' },
      { partyId: 'c2', kind: 'customer', netRevenue: '25000000' },
      { partyId: null, kind: 'other_customers', netRevenue: '10000000' },
      { partyId: null, kind: 'unattributed', netRevenue: '20000000' },
    ]);
    expect(sumField(report.byCustomer)).toEqual({ rev: '100000000', cogs: '60000000', gp: '40000000' });

    // Verify MoM comparison: 80M -> 100M (+25.00%), margin 35.00% -> 40.00% (+500 bps), opContrib 16M -> 25M (+9M).
    expect(report.comparison).toEqual({
      previousNetRevenue: '80000000',
      netRevenueDelta: '20000000',
      netRevenueChangePct: '25.00',
      previousGrossMarginPct: '35.00',
      grossMarginDeltaBps: '500',
      previousOperatingContribution: '16000000',
      operatingContributionDelta: '9000000',
    });
  });

  it('preserves exact decimal.js precision and returns null margins when net revenue is zero', () => {
    const precise = buildManagerialPnl({
      month: '2026-10',
      legalEntityId: '00000000-0000-4000-8000-000000000001',
      regime: 'tt133',
      lines: [
        { accountCode: '5111', debit: '0', credit: '99999999999999.10' },
        { accountCode: '5111', debit: '0', credit: '0.20' },
        { accountCode: '632', debit: '0.10', credit: '0' },
      ],
    });
    expect(precise.summary.netRevenue).toBe('99999999999999.3');
    expect(precise.summary.grossProfit).toBe('99999999999999.2');

    const empty = buildManagerialPnl({
      month: '2026-10',
      legalEntityId: '00000000-0000-4000-8000-000000000001',
      regime: 'tt99',
      lines: [],
    });
    expect(empty.summary.netRevenue).toBe('0');
    expect(empty.summary.grossMarginPct).toBeNull();
    expect(empty.summary.operatingContributionMarginPct).toBeNull();
  });

  it('separates >500 SQL SKU and customer overflow into other_items / other_customers instead of unattributed', () => {
    const report = buildManagerialPnl({
      month: '2026-10',
      legalEntityId: '00000000-0000-4000-8000-000000000001',
      regime: 'tt133',
      topLimit: 2,
      lines: [
        { accountCode: '5111', debit: '0', credit: '100000000' },
        { accountCode: '632', debit: '60000000', credit: '0' },
      ],
      skus: [
        { itemId: 'i1', skuCode: 'SKU-1', itemName: 'Item 1', netRevenue: '40000000', cogs: '24000000' },
        { itemId: 'i2', skuCode: 'SKU-2', itemName: 'Item 2', netRevenue: '30000000', cogs: '18000000' },
        { itemId: 'i3', skuCode: 'SKU-3', itemName: 'Item 3', netRevenue: '10000000', cogs: '6000000' },
      ],
      skuOverflow: { count: 15, netRevenue: '15000000', cogs: '9000000' },
      customers: [
        { partyId: 'c1', customerName: 'Cust 1', netRevenue: '50000000', cogs: '30000000' },
        { partyId: 'c2', customerName: 'Cust 2', netRevenue: '20000000', cogs: '12000000' },
      ],
      customerOverflow: { count: 7, netRevenue: '25000000', cogs: '15000000' },
    });

    // SKU: top2 (70M) + other_items (i3 10M + overflow 15M = 25M) + true unattributed (5M) = 100M
    expect(report.skuOverflowCount).toBe(15);
    expect(report.bySku.find((r) => r.kind === 'other_items')).toMatchObject({
      netRevenue: '25000000',
      cogs: '15000000',
      grossProfit: '10000000',
    });
    expect(report.bySku.find((r) => r.kind === 'unattributed')).toMatchObject({
      netRevenue: '5000000',
      cogs: '3000000',
      grossProfit: '2000000',
    });

    // Customer: top2 (70M) + other_customers (overflow 25M) + true unattributed (5M) = 100M
    expect(report.customerOverflowCount).toBe(7);
    expect(report.byCustomer.find((r) => r.kind === 'other_customers')).toMatchObject({
      netRevenue: '25000000',
      cogs: '15000000',
      grossProfit: '10000000',
    });
    expect(report.byCustomer.find((r) => r.kind === 'unattributed')).toMatchObject({
      netRevenue: '5000000',
      cogs: '3000000',
      grossProfit: '2000000',
    });
  });
});
