// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for issue #8644 (RISK-1): Deep Tax Risk Audit Pair 7 —
// Decree 132/2020 Art. 16.3 (30% EBITDA + 5-year FIFO carry-forward),
// Circular 96/2015 Art. 4 (TK 811 penalties, unpaid charter capital, staff welfare cap),
// and 80% Provisional CIT + 0.03%/day late-payment interest estimate (Decree 126/2020 & Decree 91/2022).
import { describe, expect, it } from 'vitest';
import {
  evaluateDecree132InterestCap,
  evaluateProvisionalCit80Pct,
  evaluateTaxRiskAudit,
  hasTk811PenaltyKeyword,
  parseProvisionalCitTaxYear,
  provisionalCitPaymentCutoff,
  sumProvisionalCitPayments3334,
  type TaxRiskAuditFacts,
  type TaxRiskPair7Facts,
} from '../src/domain/tax-risk-audit.ts';

function cleanPair7(overrides: Partial<TaxRiskPair7Facts> = {}): TaxRiskPair7Facts {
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

function factsWithPair7(pair7: Partial<TaxRiskPair7Facts>): TaxRiskAuditFacts {
  return {
    month: '2026-12',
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
    pair7CitDeductibilityProvisional: cleanPair7(pair7),
  };
}

describe('Pair 7: Household not_applicable (#8644)', () => {
  it('marks cit_deductibility_provisional as not_applicable for household entities', () => {
    const report = evaluateTaxRiskAudit(
      factsWithPair7({
        applicable: false,
        hasRelatedPartyTransactions: true,
        interestExpense6351: '500000000',
        tk811TotalDebit: '10000000',
        tk811EntryCount: 1,
        tk811PenaltyEntryCount: 1,
      }),
    );
    const p7 = report.pairs.find((p) => p.key === 'cit_deductibility_provisional');
    expect(p7).toEqual({
      key: 'cit_deductibility_provisional',
      status: 'not_applicable',
      highestSeverity: null,
      findings: [],
    });
    expect(report.score).toBe(100);
  });
});

describe('Pair 7: Decree 132/2020 Art. 16.3 (30% EBITDA + 5-year FIFO carry-forward)', () => {
  it('computes disallowed net interest and 5-year expiry schedule when netInterest > 30% EBITDA', () => {
    // operatingProfit = 200M, interestExpense = 250M, interestIncome = 50M => netInterest = 200M
    // depreciation = 100M => EBITDA = 200 + 200 + 100 = 500M => 30% cap = 150M => disallowed = 50M
    const res = evaluateDecree132InterestCap({
      year: 2026,
      interestExpense6351: '250000000',
      interestIncome515: '50000000',
      operatingProfit: '200000000',
      depreciation: '100000000',
      priorCarryforward: [],
    });
    expect(res.netInterest).toBe('200000000');
    expect(res.ebitda).toBe('500000000');
    expect(res.cap).toBe('150000000');
    expect(res.disallowedInterest).toBe('50000000');
    expect(res.newCarryforward).toEqual({
      originYear: 2026,
      remainingAmount: '50000000',
      expiresAfterYear: 2031,
    });

    const report = evaluateTaxRiskAudit(
      factsWithPair7({
        hasRelatedPartyTransactions: true,
        interestExpense6351: '250000000',
        interestIncome515: '50000000',
        operatingProfit: '200000000',
        depreciation: '100000000',
        registeredCharterCapital: '1000000000',
        paidInCapital4111: '1000000000',
      }),
    );
    const p7 = report.pairs.find((p) => p.key === 'cit_deductibility_provisional');
    expect(p7?.status).toBe('finding');
    expect(p7?.highestSeverity).toBe('high');
    expect(p7?.findings).toEqual([
      {
        pair: 'cit_deductibility_provisional',
        code: 'cit_decree132_interest_cap',
        severity: 'high',
        hardBlocker: false,
        count: 1,
        amount: '50000000',
      },
    ]);
  });

  it('skips Decree 132 cap when hasRelatedPartyTransactions is false', () => {
    const report = evaluateTaxRiskAudit(
      factsWithPair7({
        hasRelatedPartyTransactions: false,
        interestExpense6351: '250000000',
        operatingProfit: '100000000',
        registeredCharterCapital: '1000000000',
        paidInCapital4111: '1000000000',
      }),
    );
    const p7 = report.pairs.find((p) => p.key === 'cit_deductibility_provisional');
    expect(p7?.status).toBe('clean');
    expect(p7?.findings).toEqual([]);
  });

  it('caps at 0 when EBITDA is negative, disallowing entire netInterest', () => {
    const res = evaluateDecree132InterestCap({
      year: 2026,
      interestExpense6351: '80000000',
      interestIncome515: '10000000',
      operatingProfit: '-200000000',
      depreciation: '30000000',
      priorCarryforward: [],
    });
    expect(res.netInterest).toBe('70000000');
    expect(res.ebitda).toBe('-100000000');
    expect(res.cap).toBe('0');
    expect(res.disallowedInterest).toBe('70000000');
  });

  it('allocates prior carry-forward FIFO and warns medium on amount expiring at year-end', () => {
    // operatingProfit = 900M, netInterest = 50M, depreciation = 50M => EBITDA = 1,000M => cap = 300M
    // availableRoom = 300M - 50M = 250M.
    // Prior buckets: 2020 (expired, ignored), 2021 (300M, expires end of 2026), 2023 (100M, expires end of 2028)
    // FIFO deducts 250M from 2021 => 50M left from 2021 expires at end of 2026!
    const res = evaluateDecree132InterestCap({
      year: 2026,
      interestExpense6351: '50000000',
      interestIncome515: '0',
      operatingProfit: '900000000',
      depreciation: '50000000',
      priorCarryforward: [
        { originYear: 2023, remainingAmount: '100000000' },
        { originYear: 2020, remainingAmount: '40000000' },
        { originYear: 2021, remainingAmount: '300000000' },
      ],
    });
    expect(res.disallowedInterest).toBe('0');
    expect(res.deductibleFromCarryforward).toBe('250000000');
    expect(res.expiringAtYearEndAmount).toBe('50000000');
    expect(res.expiringCount).toBe(1);
    expect(res.fifoAllocations).toEqual([
      {
        originYear: 2021,
        expiresAfterYear: 2026,
        openingRemaining: '300000000',
        deductedThisYear: '250000000',
        closingRemaining: '50000000',
        expiredAtYearEnd: true,
      },
      {
        originYear: 2023,
        expiresAfterYear: 2028,
        openingRemaining: '100000000',
        deductedThisYear: '0',
        closingRemaining: '100000000',
        expiredAtYearEnd: false,
      },
    ]);

    const report = evaluateTaxRiskAudit(
      factsWithPair7({
        hasRelatedPartyTransactions: true,
        interestExpense6351: '50000000',
        operatingProfit: '900000000',
        depreciation: '50000000',
        registeredCharterCapital: '1000000000',
        paidInCapital4111: '1000000000',
        priorDisallowedInterestCarryforward: [
          { originYear: 2021, remainingAmount: '300000000' },
          { originYear: 2023, remainingAmount: '100000000' },
        ],
      }),
    );
    const p7 = report.pairs.find((p) => p.key === 'cit_deductibility_provisional');
    expect(p7?.findings).toEqual([
      {
        pair: 'cit_deductibility_provisional',
        code: 'cit_decree132_carryforward_expiring',
        severity: 'medium',
        hardBlocker: false,
        count: 1,
        amount: '50000000',
      },
    ]);
  });
});

describe('Pair 7: Circular 96/2015 Art. 4 checks', () => {
  it('detects penalty keywords on TK 811 as high and non-penalty 811 as medium', () => {
    expect(hasTk811PenaltyKeyword('Nộp phạt vi phạm hành chính thuế')).toBe(true);
    expect(hasTk811PenaltyKeyword('Tiền chậm nộp thuế GTGT')).toBe(true);
    expect(hasTk811PenaltyKeyword('Truy thu thuế theo quyết định')).toBe(true);
    expect(hasTk811PenaltyKeyword('Thanh lý máy in cũ')).toBe(false);

    const highReport = evaluateTaxRiskAudit(
      factsWithPair7({
        tk811TotalDebit: '15000000',
        tk811EntryCount: 2,
        tk811PenaltyEntryCount: 1,
      }),
    );
    expect(highReport.pairs.find((p) => p.key === 'cit_deductibility_provisional')?.findings).toEqual([
      {
        pair: 'cit_deductibility_provisional',
        code: 'cit_tt96_tk811_penalties',
        severity: 'high',
        hardBlocker: false,
        count: 2,
        amount: '15000000',
      },
    ]);

    const medReport = evaluateTaxRiskAudit(
      factsWithPair7({
        tk811TotalDebit: '4000000',
        tk811EntryCount: 1,
        tk811PenaltyEntryCount: 0,
      }),
    );
    expect(medReport.pairs.find((p) => p.key === 'cit_deductibility_provisional')?.findings).toEqual([
      {
        pair: 'cit_deductibility_provisional',
        code: 'cit_tt96_tk811_penalties',
        severity: 'medium',
        hardBlocker: false,
        count: 1,
        amount: '4000000',
      },
    ]);
  });

  it('checks unpaid charter capital: high on shortfall, low prompt when null & 4111==0, clean when paid in full', () => {
    const shortfall = evaluateTaxRiskAudit(
      factsWithPair7({
        interestExpense6351: '30000000',
        registeredCharterCapital: '1000000000',
        paidInCapital4111: '600000000',
      }),
    );
    expect(shortfall.pairs.find((p) => p.key === 'cit_deductibility_provisional')?.findings).toEqual([
      {
        pair: 'cit_deductibility_provisional',
        code: 'cit_tt96_unpaid_charter_capital',
        severity: 'high',
        hardBlocker: false,
        count: 1,
        amount: '400000000',
      },
    ]);

    const prompt = evaluateTaxRiskAudit(
      factsWithPair7({
        interestExpense6351: '30000000',
        registeredCharterCapital: null,
        paidInCapital4111: '0',
      }),
    );
    expect(prompt.pairs.find((p) => p.key === 'cit_deductibility_provisional')?.findings).toEqual([
      {
        pair: 'cit_deductibility_provisional',
        code: 'cit_tt96_unpaid_charter_capital',
        severity: 'low',
        hardBlocker: false,
        count: 1,
        amount: '30000000',
      },
    ]);

    const paid = evaluateTaxRiskAudit(
      factsWithPair7({
        interestExpense6351: '30000000',
        registeredCharterCapital: '1000000000',
        paidInCapital4111: '1000000000',
      }),
    );
    expect(paid.pairs.find((p) => p.key === 'cit_deductibility_provisional')?.findings).toEqual([]);
  });

  it('flags staff welfare exceeding 1 month average actual salary as medium', () => {
    // 10 months elapsed, ytd334Credit = 500M => avgMonthlySalary = 50M; ytdWelfare = 65M => excess = 15M
    const report = evaluateTaxRiskAudit(
      factsWithPair7({
        monthNumber: 10,
        ytd334SalaryCredit: '500000000',
        ytdWelfareExpense: '65000000',
      }),
    );
    expect(report.pairs.find((p) => p.key === 'cit_deductibility_provisional')?.findings).toEqual([
      {
        pair: 'cit_deductibility_provisional',
        code: 'cit_tt96_welfare_cap',
        severity: 'medium',
        hardBlocker: false,
        count: 1,
        amount: '15000000',
      },
    ]);

    const clean = evaluateTaxRiskAudit(
      factsWithPair7({
        monthNumber: 10,
        ytd334SalaryCredit: '500000000',
        ytdWelfareExpense: '50000000',
      }),
    );
    expect(clean.pairs.find((p) => p.key === 'cit_deductibility_provisional')?.findings).toEqual([]);
  });
});

describe('Pair 7: 80% Provisional CIT & 0.03%/day late-payment interest (Decree 126/2020 & Decree 91/2022)', () => {
  it('skips Q1-Q3, emits medium in Q4 before Jan 30, and emits high + 0.03%/day interest after Jan 30', () => {
    const q3 = evaluateProvisionalCit80Pct({
      year: 2026,
      monthNumber: 9,
      today: '2026-09-30',
      estimateYtd: '100000000',
      provisionalPaid3334: '0',
    });
    expect(q3.applicable).toBe(false);

    // Q4 before deadline (2027-01-30): 80% of 100M = 80M, paid = 50M => shortfall = 30M, overdue = false
    const q4OnTime = evaluateProvisionalCit80Pct({
      year: 2026,
      monthNumber: 12,
      today: '2027-01-20',
      estimateYtd: '100000000',
      provisionalPaid3334: '50000000',
    });
    expect(q4OnTime).toEqual({
      applicable: true,
      deadline: '2027-01-30',
      threshold80Pct: '80000000',
      shortfall: '30000000',
      overdue: false,
      lateDays: 0,
      lateInterestEstimate: '0',
    });

    const medReport = evaluateTaxRiskAudit(
      factsWithPair7({
        year: 2026,
        monthNumber: 12,
        today: '2027-01-20',
        citEstimateYtd: '100000000',
        provisionalPaid3334: '50000000',
      }),
    );
    expect(medReport.pairs.find((p) => p.key === 'cit_deductibility_provisional')?.findings).toEqual([
      {
        pair: 'cit_deductibility_provisional',
        code: 'cit_provisional_under_80pct',
        severity: 'medium',
        hardBlocker: false,
        count: 1,
        amount: '30000000',
      },
    ]);

    // After Jan 30: 2027-02-09 is 10 days after 2027-01-30.
    // Late interest = 30,000,000 * 0.0003 * 10 = 90,000 VND.
    const overdue = evaluateProvisionalCit80Pct({
      year: 2026,
      monthNumber: 12,
      today: '2027-02-09',
      estimateYtd: '100000000',
      provisionalPaid3334: '50000000',
    });
    expect(overdue).toEqual({
      applicable: true,
      deadline: '2027-01-30',
      threshold80Pct: '80000000',
      shortfall: '30000000',
      overdue: true,
      lateDays: 10,
      lateInterestEstimate: '90000',
    });

    const highReport = evaluateTaxRiskAudit(
      factsWithPair7({
        year: 2026,
        monthNumber: 12,
        today: '2027-02-09',
        citEstimateYtd: '100000000',
        provisionalPaid3334: '50000000',
      }),
    );
    expect(highReport.pairs.find((p) => p.key === 'cit_deductibility_provisional')?.findings).toEqual([
      {
        pair: 'cit_deductibility_provisional',
        code: 'cit_provisional_under_80pct',
        severity: 'high',
        hardBlocker: false,
        count: 1,
        amount: '30000000',
      },
    ]);
  });

  it('parses explicit tax year attribution on 3334 descriptions and ignores bare payment dates (#8688)', () => {
    expect(parseProvisionalCitTaxYear('Tạm nộp thuế TNDN Q4/2026')).toBe(2026);
    expect(parseProvisionalCitTaxYear('Tạm nộp thuế TNDN Q4 / 2026')).toBe(2026);
    expect(parseProvisionalCitTaxYear('Tam nop thue TNDN quy IV nam 2026')).toBe(2026);
    expect(parseProvisionalCitTaxYear('Tạm nộp thuế TNDN năm 2026 (UNC ngày 20/01/2027)')).toBe(2026);
    expect(parseProvisionalCitTaxYear('TNDN: 2027-01-20 (Q4/2026)')).toBe(2026);
    expect(parseProvisionalCitTaxYear('Nộp thuế TNDN kỳ tính thuế 2026')).toBe(2026);
    expect(parseProvisionalCitTaxYear('Provisional CIT FY2026')).toBe(2026);
    expect(parseProvisionalCitTaxYear('Tạm nộp thuế TNDN [cit-provisional:2026]')).toBe(2026);
    expect(parseProvisionalCitTaxYear('Tạm nộp thuế TNDN 2026')).toBe(2026);

    // Unattributed or bare payment dates must return null.
    expect(parseProvisionalCitTaxYear('Tạm nộp thuế TNDN')).toBeNull();
    expect(parseProvisionalCitTaxYear('UNC ngày 20/01/2027 tạm nộp thuế TNDN')).toBeNull();
    expect(parseProvisionalCitTaxYear('Chuyển khoản 20260120 nộp thuế TNDN')).toBeNull();
    // Ambiguous multiple tax years must return null.
    expect(parseProvisionalCitTaxYear('Tạm nộp thuế TNDN năm 2025 và năm 2026')).toBeNull();
  });

  it('separates 3334 payment cutoff from annual estimate cutoff without double-counting across years (#8688)', () => {
    expect(provisionalCitPaymentCutoff(2026, 12, '2026-12-31')).toBe('2027-01-30');
    expect(provisionalCitPaymentCutoff(2026, 10, '2026-10-31')).toBe('2026-10-31');
    expect(provisionalCitPaymentCutoff(2026, 11, '2026-11-30')).toBe('2026-11-30');

    const entries = [
      { entryDate: '2026-12-10', debit: '50000000', description: 'Tạm nộp thuế TNDN' },
      // On-time Jan payment explicitly attributed to 2026 -> clears 2026, excluded from 2027.
      { entryDate: '2027-01-20', debit: '20000000', description: 'Tạm nộp thuế TNDN Q4/2026' },
      // Boundary date Jan 30 explicitly attributed to 2026 -> clears 2026, excluded from 2027.
      { entryDate: '2027-01-30', debit: '10000000', description: 'Tạm nộp thuế TNDN năm 2026' },
      // Unattributed Jan payment -> excluded from 2026, counted in 2027.
      { entryDate: '2027-01-15', debit: '15000000', description: 'Tạm nộp thuế TNDN' },
      // Late payment after Jan 30 attributed to 2026 -> excluded from both 2026 (late) and 2027 (prior year).
      { entryDate: '2027-01-31', debit: '25000000', description: 'Tạm nộp thuế TNDN năm 2026' },
    ] as const;

    const paid2026 = sumProvisionalCitPayments3334({
      year: 2026,
      monthNumber: 12,
      periodLastDate: '2026-12-31',
      entries,
    });
    expect(paid2026).toBe('80000000');

    const eval2026 = evaluateProvisionalCit80Pct({
      year: 2026,
      monthNumber: 12,
      today: '2027-02-09',
      estimateYtd: '100000000',
      provisionalPaid3334: paid2026,
    });
    expect(eval2026.shortfall).toBe('0');
    expect(eval2026.lateInterestEstimate).toBe('0');

    const paid2027 = sumProvisionalCitPayments3334({
      year: 2027,
      monthNumber: 12,
      periodLastDate: '2027-12-31',
      entries,
    });
    expect(paid2027).toBe('15000000');
  });

  it('marks 80% provisional CIT check unavailable for non-calendar fiscal years while preserving calendar-year check (#8688)', () => {
    const nonCal = evaluateProvisionalCit80Pct({
      year: 2026,
      monthNumber: 12,
      today: '2027-02-09',
      estimateYtd: '100000000',
      provisionalPaid3334: '0',
      calendarYear: false,
    });
    expect(nonCal.applicable).toBe(false);
    expect(nonCal.shortfall).toBe('0');

    const nonCalReport = evaluateTaxRiskAudit(
      factsWithPair7({
        year: 2026,
        monthNumber: 12,
        today: '2027-02-09',
        citEstimateYtd: '100000000',
        provisionalPaid3334: '0',
        calendarYear: false,
      }),
    );
    expect(nonCalReport.pairs.find((p) => p.key === 'cit_deductibility_provisional')?.findings).toEqual([]);

    const calReport = evaluateTaxRiskAudit(
      factsWithPair7({
        year: 2026,
        monthNumber: 12,
        today: '2027-02-09',
        citEstimateYtd: '100000000',
        provisionalPaid3334: '0',
        calendarYear: true,
      }),
    );
    expect(calReport.pairs.find((p) => p.key === 'cit_deductibility_provisional')?.findings).toEqual([
      {
        pair: 'cit_deductibility_provisional',
        code: 'cit_provisional_under_80pct',
        severity: 'high',
        hardBlocker: false,
        count: 1,
        amount: '80000000',
      },
    ]);
  });
});
