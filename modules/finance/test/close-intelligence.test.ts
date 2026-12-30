// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 39-3 pure domain modules (Refs #13831):
// - variance-memo.ts (materiality bands, decimal.js accuracy, empty-org no_data, MoM/YoY)
// - cashflow-tax-trends.ts (3-6 month streaks/spikes, empty-org no_data)
// - close-summary-draft.ts (Email/Zalo draft, no auto-send, internal warnings separation, sanitization)
import { describe, expect, it } from 'vitest';
import {
  analyzeCashflowTaxTrends,
  buildPeriodWindow,
  rollOpeningVatCredit,
  rollVatMonth,
  shiftMonth,
} from '../src/domain/cashflow-tax-trends.ts';
import {
  CLOSE_SUMMARY_HUMAN_REVIEW_NOTICE_VI,
  buildCloseSummaryDraft,
} from '../src/domain/close-summary-draft.ts';
import { buildVarianceMemo, formatAmountPlain } from '../src/domain/variance-memo.ts';

const ENTITY = '00000000-0000-7000-8000-000000000011';

describe('variance-memo domain', () => {
  it('returns honest no_data status when org has no accounting records', () => {
    const res = buildVarianceMemo({
      period: '2026-11',
      legalEntityId: ENTITY,
      sourcesPresent: {
        hasJournalEntries: false,
        hasVatReturn: false,
        hasBankStatement: false,
        hasPitData: false,
        hasCitData: false,
        hasPriorMonth: false,
        hasPriorYear: false,
      },
      taxGl: {
        inputVatReturn: null,
        inputVatLedger133: null,
        outputVatReturn: null,
        outputVatLedger3331: null,
        revenueVatReturn: null,
        revenueLedger511: null,
        pitWithheldReturn: null,
        pitLedger3335: null,
        citEstimatedPayable: null,
        citLedger3334: null,
        bankStatementEnding: null,
        bankLedger112Closing: null,
      },
    });

    expect(res.status).toBe('no_data');
    expect(res.hasData).toBe(false);
    expect(res.items).toEqual([]);
    expect(res.counts.total).toBe(0);
    expect(res.allowedNumericTokens).toEqual([]);
  });

  it('classifies material, moderate, aligned, zero_baseline, and missing_source using exact decimals', () => {
    const res = buildVarianceMemo({
      period: '2026-11',
      legalEntityId: ENTITY,
      entityName: 'Cong ty TNHH Test',
      currency: 'VND',
      sourcesPresent: {
        hasJournalEntries: true,
        hasVatReturn: true,
        hasBankStatement: true,
        hasPitData: false,
        hasCitData: true,
        hasPriorMonth: true,
        hasPriorYear: false,
      },
      taxGl: {
        inputVatReturn: '10000000',
        inputVatLedger133: '16000000', // +6,000,000 (+60%) -> material
        outputVatReturn: '20000000',
        outputVatLedger3331: '20000000', // 0 -> aligned
        revenueVatReturn: '200000000',
        revenueLedger511: '200500000', // +500,000 (+0.25%) -> moderate
        pitWithheldReturn: null,
        pitLedger3335: '1500000', // missing_source
        citEstimatedPayable: '0',
        citLedger3334: '3000000', // zero_baseline
        bankStatementEnding: '50000000.10',
        bankLedger112Closing: '50000000.30', // +0.20 (no float drift!) -> aligned
      },
      flux: [
        {
          key: 'mom_revenue',
          kind: 'mom',
          labelVi: 'Doanh thu thuần MoM',
          labelEn: 'Net revenue MoM',
          baselineAmount: '100000000',
          currentAmount: '140000000',
        },
      ],
    });

    expect(res.status).toBe('ok');
    expect(res.hasData).toBe(true);
    const byId = new Map(res.items.map((i) => [i.id, i]));
    expect(byId.get('vat_input_133')?.materiality).toBe('material');
    expect(byId.get('vat_input_133')?.deltaAmount).toBe('6000000');
    expect(byId.get('vat_output_3331')?.materiality).toBe('aligned');
    expect(byId.get('revenue_511')?.materiality).toBe('moderate');
    expect(byId.get('pit_3335')).toBeUndefined();
    expect(byId.get('cit_3334')?.materiality).toBe('zero_baseline');
    expect(byId.get('bank_cash_112')?.deltaAmount).toBe('0.2');
    expect(byId.get('bank_cash_112')?.materiality).toBe('aligned');
    expect(byId.get('flux_mom_mom_revenue')?.deltaPct).toBe('40');
    expect(res.allowedNumericTokens).toContain('6000000');
    expect(res.payloadSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(formatAmountPlain('1234567.5', 'VND', 'vi')).toBe('1.234.567,5 VND');
  });

  it('uses percentage-only bands for non-VND currencies instead of VND floors', () => {
    const res = buildVarianceMemo({
      period: '2026-11',
      legalEntityId: ENTITY,
      currency: 'USD',
      sourcesPresent: {
        hasJournalEntries: true,
        hasVatReturn: false,
        hasBankStatement: true,
        hasPitData: false,
        hasCitData: false,
        hasPriorMonth: false,
        hasPriorYear: false,
      },
      taxGl: {
        inputVatReturn: null,
        inputVatLedger133: null,
        outputVatReturn: null,
        outputVatLedger3331: null,
        revenueVatReturn: null,
        revenueLedger511: null,
        pitWithheldReturn: null,
        pitLedger3335: null,
        citEstimatedPayable: null,
        citLedger3334: null,
        bankStatementEnding: '1000000',
        bankLedger112Closing: '1090000', // +9% -> moderate, NOT aligned under VND floors!
      },
    });
    const bank = res.items.find((i) => i.id === 'bank_cash_112');
    expect(bank?.materiality).toBe('moderate');
  });
});

describe('cashflow-tax-trends domain', () => {
  it('shifts months across year boundaries and builds 3-6 month windows', () => {
    expect(shiftMonth('2026-01', -1)).toBe('2025-12');
    expect(shiftMonth('2026-12', 1)).toBe('2027-01');
    expect(buildPeriodWindow('2026-03', 3)).toEqual(['2026-01', '2026-02', '2026-03']);
  });

  it('returns honest no_data state with zero alerts when all periods are empty', () => {
    const res = analyzeCashflowTaxTrends({
      legalEntityId: ENTITY,
      endPeriod: '2026-11',
      lookbackMonths: 3,
      points: [],
    });

    expect(res.status).toBe('no_data');
    expect(res.hasData).toBe(false);
    expect(res.alerts).toEqual([]);
    expect(res.counts.total).toBe(0);
    expect(res.advisoryOnly).toBe(true);
    expect(res.autoPosted).toBe(false);
  });

  it('fires streak, VAT spike, ratio, effective rate shift, and DSO/DPO alerts deterministically', () => {
    const res = analyzeCashflowTaxTrends({
      legalEntityId: ENTITY,
      endPeriod: '2026-06',
      lookbackMonths: 4,
      points: [
        {
          period: '2026-03',
          hasJournalEntries: true,
          hasBankFlows: true,
          hasVatActivity: true,
          bankInflow: '100000000',
          bankOutflow: '120000000',
          endingCash: '50000000',
          revenue: '100000000',
          cogsOrExpense: '60000000',
          outputVat: '10000000',
          inputVat: '6000000',
          vatPayable: '4000000',
          receivablesClosing: '50000000',
          payablesClosing: '30000000',
        },
        {
          period: '2026-04',
          hasJournalEntries: true,
          hasBankFlows: true,
          hasVatActivity: true,
          bankInflow: '90000000',
          bankOutflow: '115000000',
          endingCash: '25000000',
          revenue: '100000000',
          cogsOrExpense: '60000000',
          outputVat: '10000000',
          inputVat: '6000000',
          vatPayable: '4000000',
          receivablesClosing: '50000000',
          payablesClosing: '30000000',
        },
        {
          period: '2026-05',
          hasJournalEntries: true,
          hasBankFlows: true,
          hasVatActivity: true,
          bankInflow: '80000000',
          bankOutflow: '110000000',
          endingCash: '-5000000',
          revenue: '100000000',
          cogsOrExpense: '60000000',
          outputVat: '10000000',
          inputVat: '6000000',
          vatPayable: '4000000',
          receivablesClosing: '50000000',
          payablesClosing: '30000000',
        },
        {
          period: '2026-06',
          hasJournalEntries: true,
          hasBankFlows: true,
          hasVatActivity: true,
          bankInflow: '50000000',
          bankOutflow: '90000000',
          endingCash: '-45000000',
          revenue: '200000000',
          cogsOrExpense: '60000000',
          outputVat: '30000000', // effective rate 15% vs 10% (+5 pp)
          inputVat: '2000000', // ratio 6.67% (low) & diff 28M (spike)
          vatPayable: '28000000', // spike vs 4M avg
          receivablesClosing: '500000000', // high DSO (75d)
          payablesClosing: '180000000', // high DPO (90d)
        },
      ],
    });

    const codes = new Set(res.alerts.map((a) => a.code));
    expect(codes.has('NEGATIVE_CASHFLOW_STREAK')).toBe(true);
    expect(codes.has('NEGATIVE_ENDING_CASH')).toBe(true);
    expect(codes.has('VAT_PAYABLE_SPIKE')).toBe(true);
    expect(codes.has('INVOICE_VAT_DIFF_SPIKE')).toBe(true);
    expect(codes.has('INPUT_TO_OUTPUT_VAT_LOW')).toBe(true);
    expect(codes.has('EFFECTIVE_VAT_RATE_SHIFT')).toBe(true);
    expect(codes.has('DSO_SPIKE')).toBe(true);
    expect(codes.has('DPO_SPIKE')).toBe(true);
    expect(res.summary.maxNegativeNetStreak).toBe(4);
    expect(res.summary.currentNegativeNetStreak).toBe(4);
  });

  it('detects INPUT_TO_OUTPUT_VAT_HIGH when input VAT exceeds 120% of output VAT', () => {
    const res = analyzeCashflowTaxTrends({
      legalEntityId: ENTITY,
      endPeriod: '2026-06',
      lookbackMonths: 3,
      points: [
        {
          period: '2026-06',
          hasJournalEntries: true,
          hasBankFlows: false,
          hasVatActivity: true,
          bankInflow: null,
          bankOutflow: null,
          endingCash: null,
          revenue: '100000000',
          cogsOrExpense: null,
          outputVat: '10000000',
          inputVat: '15000000',
          vatPayable: '0',
          receivablesClosing: null,
          payablesClosing: null,
        },
      ],
    });
    expect(res.alerts.some((a) => a.code === 'INPUT_TO_OUTPUT_VAT_HIGH')).toBe(true);
    expect(res.alerts.some((a) => a.code === 'MISSING_PERIOD_DATA')).toBe(true);
  });

  it('does not bridge negative cashflow streaks across missing periods', () => {
    const res = analyzeCashflowTaxTrends({
      legalEntityId: ENTITY,
      endPeriod: '2026-06',
      lookbackMonths: 4,
      points: [
        {
          period: '2026-03',
          hasJournalEntries: true,
          hasBankFlows: true,
          hasVatActivity: false,
          bankInflow: '10000000',
          bankOutflow: '20000000',
          endingCash: '10000000',
          revenue: null,
          cogsOrExpense: null,
          outputVat: null,
          inputVat: null,
          vatPayable: null,
          receivablesClosing: null,
          payablesClosing: null,
        },
        {
          period: '2026-05',
          hasJournalEntries: true,
          hasBankFlows: true,
          hasVatActivity: false,
          bankInflow: '10000000',
          bankOutflow: '25000000',
          endingCash: '5000000',
          revenue: null,
          cogsOrExpense: null,
          outputVat: null,
          inputVat: null,
          vatPayable: null,
          receivablesClosing: null,
          payablesClosing: null,
        },
        {
          period: '2026-06',
          hasJournalEntries: false,
          hasBankFlows: false,
          hasVatActivity: false,
          bankInflow: null,
          bankOutflow: null,
          endingCash: null,
          revenue: null,
          cogsOrExpense: null,
          outputVat: null,
          inputVat: null,
          vatPayable: null,
          receivablesClosing: null,
          payablesClosing: null,
        },
      ],
    });
    expect(res.summary.maxNegativeNetStreak).toBe(1);
    expect(res.summary.currentNegativeNetStreak).toBe(0);
    expect(res.alerts.some((a) => a.code === 'NEGATIVE_CASHFLOW_STREAK')).toBe(false);
  });

  it('does not falsely report recovery when trailing month lacks cash data', () => {
    const res = analyzeCashflowTaxTrends({
      legalEntityId: ENTITY,
      endPeriod: '2026-06',
      lookbackMonths: 4,
      points: [
        {
          period: '2026-03',
          hasJournalEntries: true,
          hasBankFlows: true,
          hasVatActivity: false,
          bankInflow: '10000000',
          bankOutflow: '20000000',
          endingCash: '10000000',
          revenue: null,
          cogsOrExpense: null,
          outputVat: null,
          inputVat: null,
          vatPayable: null,
          receivablesClosing: null,
          payablesClosing: null,
        },
        {
          period: '2026-04',
          hasJournalEntries: true,
          hasBankFlows: true,
          hasVatActivity: false,
          bankInflow: '10000000',
          bankOutflow: '20000000',
          endingCash: '5000000',
          revenue: null,
          cogsOrExpense: null,
          outputVat: null,
          inputVat: null,
          vatPayable: null,
          receivablesClosing: null,
          payablesClosing: null,
        },
        {
          period: '2026-05',
          hasJournalEntries: true,
          hasBankFlows: true,
          hasVatActivity: false,
          bankInflow: '10000000',
          bankOutflow: '20000000',
          endingCash: '0',
          revenue: null,
          cogsOrExpense: null,
          outputVat: null,
          inputVat: null,
          vatPayable: null,
          receivablesClosing: null,
          payablesClosing: null,
        },
        {
          period: '2026-06',
          hasJournalEntries: false,
          hasBankFlows: false,
          hasVatActivity: false,
          bankInflow: null,
          bankOutflow: null,
          endingCash: null,
          revenue: null,
          cogsOrExpense: null,
          outputVat: null,
          inputVat: null,
          vatPayable: null,
          receivablesClosing: null,
          payablesClosing: null,
        },
      ],
    });
    const streak = res.alerts.find((a) => a.code === 'NEGATIVE_CASHFLOW_STREAK');
    expect(streak?.severity).toBe('high');
    expect(streak?.period).toBe('2026-05');
    expect(streak?.titleVi).not.toContain('hồi phục');
    expect(streak?.titleEn).not.toContain('recovered');
  });

  it('handles two equal negative streaks (-, -, +, -, -, null) without falsely reporting recovery', () => {
    const mk = (period: string, inflow: string | null, outflow: string | null) => ({
      period,
      hasJournalEntries: inflow !== null,
      hasBankFlows: inflow !== null,
      hasVatActivity: false,
      bankInflow: inflow,
      bankOutflow: outflow,
      endingCash: inflow !== null ? '1000000' : null,
      revenue: null,
      cogsOrExpense: null,
      outputVat: null,
      inputVat: null,
      vatPayable: null,
      receivablesClosing: null,
      payablesClosing: null,
    });
    const res = analyzeCashflowTaxTrends({
      legalEntityId: ENTITY,
      endPeriod: '2026-06',
      lookbackMonths: 6,
      points: [
        mk('2026-01', '10000000', '20000000'),
        mk('2026-02', '10000000', '20000000'),
        mk('2026-03', '30000000', '10000000'),
        mk('2026-04', '10000000', '20000000'),
        mk('2026-05', '10000000', '20000000'),
        mk('2026-06', null, null),
      ],
    });
    const streak = res.alerts.find((a) => a.code === 'NEGATIVE_CASHFLOW_STREAK');
    expect(streak?.severity).toBe('medium');
    expect(streak?.period).toBe('2026-05');
    expect(streak?.titleVi).not.toContain('hồi phục');
  });

  it('never places item counts inside allowedNumericTokens', () => {
    const memo = buildVarianceMemo({
      period: '2026-11',
      legalEntityId: ENTITY,
      sourcesPresent: {
        hasJournalEntries: true,
        hasVatReturn: true,
        hasBankStatement: false,
        hasPitData: false,
        hasCitData: false,
        citApplicable: false,
        hasPriorMonth: false,
        hasPriorYear: false,
      },
      taxGl: {
        inputVatReturn: '10000000',
        inputVatLedger133: '10000000',
        outputVatReturn: '20000000',
        outputVatLedger3331: '20000000',
        revenueVatReturn: '200000000',
        revenueLedger511: '200000000',
        pitWithheldReturn: null,
        pitLedger3335: null,
        citEstimatedPayable: null,
        citLedger3334: null,
        bankStatementEnding: null,
        bankLedger112Closing: null,
      },
    });
    expect(memo.counts.aligned).toBe(3);
    expect(memo.allowedNumericTokens).not.toContain('3');
    expect(memo.missingSources.some((m) => m.key === 'cit_data')).toBe(false);
    expect(memo.items.some((i) => i.id === 'cit_3334')).toBe(false);
  });

  it('keeps DSO/DPO at 0 when ending balance is fully settled and includes zero-VAT periods in spike baselines', () => {
    const res = analyzeCashflowTaxTrends({
      legalEntityId: ENTITY,
      endPeriod: '2026-06',
      lookbackMonths: 3,
      points: [
        {
          period: '2026-04',
          hasJournalEntries: true,
          hasBankFlows: false,
          hasVatActivity: true,
          bankInflow: null,
          bankOutflow: null,
          endingCash: null,
          revenue: '100000000',
          cogsOrExpense: '60000000',
          outputVat: '10000000',
          inputVat: '0',
          vatPayable: '10000000',
          receivablesClosing: '300000000', // 90d
          payablesClosing: '180000000', // 90d
        },
        {
          period: '2026-05',
          hasJournalEntries: true,
          hasBankFlows: false,
          hasVatActivity: true,
          bankInflow: null,
          bankOutflow: null,
          endingCash: null,
          revenue: '100000000',
          cogsOrExpense: '60000000',
          outputVat: '0',
          inputVat: '0',
          vatPayable: '0',
          receivablesClosing: '0',
          payablesClosing: '0',
        },
        {
          period: '2026-06',
          hasJournalEntries: true,
          hasBankFlows: false,
          hasVatActivity: true,
          bankInflow: null,
          bankOutflow: null,
          endingCash: null,
          revenue: '100000000',
          cogsOrExpense: '60000000',
          outputVat: '10000000',
          inputVat: '0',
          vatPayable: '10000000',
          receivablesClosing: '0', // fully paid -> DSO 0, no stale 90d alert
          payablesClosing: '0', // fully paid -> DPO 0, no stale 90d alert
        },
      ],
    });
    expect(res.summary.latestDsoDays).toBe('0');
    expect(res.summary.latestDpoDays).toBe('0');
    expect(res.alerts.some((a) => a.code === 'DSO_SPIKE')).toBe(false);
    expect(res.alerts.some((a) => a.code === 'DPO_SPIKE')).toBe(false);
    const vatSpike = res.alerts.find((a) => a.code === 'VAT_PAYABLE_SPIKE');
    expect(vatSpike).toBeDefined();
    expect(vatSpike?.baselineValue).toBe('5000000');
  });

  it('breaks a prior negative cashflow streak when a subsequent month records zero net cashflow', () => {
    const res = analyzeCashflowTaxTrends({
      legalEntityId: ENTITY,
      endPeriod: '2026-05',
      lookbackMonths: 3,
      points: [
        {
          period: '2026-03',
          hasJournalEntries: true,
          hasBankFlows: true,
          hasVatActivity: false,
          bankInflow: '0',
          bankOutflow: '10000000',
          endingCash: '90000000',
          revenue: null,
          cogsOrExpense: '10000000',
          outputVat: null,
          inputVat: null,
          vatPayable: null,
          receivablesClosing: null,
          payablesClosing: null,
        },
        {
          period: '2026-04',
          hasJournalEntries: true,
          hasBankFlows: true,
          hasVatActivity: false,
          bankInflow: '0',
          bankOutflow: '8000000',
          endingCash: '82000000',
          revenue: null,
          cogsOrExpense: '8000000',
          outputVat: null,
          inputVat: null,
          vatPayable: null,
          receivablesClosing: null,
          payablesClosing: null,
        },
        {
          period: '2026-05',
          hasJournalEntries: true,
          hasBankFlows: true,
          hasVatActivity: false,
          bankInflow: '0',
          bankOutflow: '0',
          endingCash: '82000000',
          revenue: null,
          cogsOrExpense: null,
          outputVat: null,
          inputVat: null,
          vatPayable: null,
          receivablesClosing: null,
          payablesClosing: null,
        },
      ],
    });
    const may = res.series.find((s) => s.period === '2026-05');
    expect(may?.netCashflow).toBe('0');
    expect(res.summary.periodsWithBank).toBe(3);
    expect(res.summary.maxNegativeNetStreak).toBe(2);
    expect(res.summary.currentNegativeNetStreak).toBe(0);
    const streakAlert = res.alerts.find((a) => a.code === 'NEGATIVE_CASHFLOW_STREAK');
    expect(streakAlert?.severity).toBe('low');
    expect(streakAlert?.period).toBe('2026-04');
  });

  it('rolls opening VAT carryover month-by-month so 3-month and 6-month lookbacks match (#13931)', () => {
    const monthly = [
      { period: '2026-01', inputVat: '0', outputVat: '10000000' },
      { period: '2026-02', inputVat: '10000000', outputVat: '0' },
      { period: '2026-03', inputVat: '0', outputVat: '10000000' },
    ];
    const runLookback = (windowStart: string, notDeductible = new Map<string, string>()) => {
      const prior = monthly.filter((m) => m.period < windowStart);
      let runningCredit = rollOpeningVatCredit(prior, notDeductible);
      const out = new Map<string, string>();
      for (const row of monthly.filter((m) => m.period >= windowStart)) {
        const rolled = rollVatMonth(runningCredit, row.inputVat, row.outputVat, notDeductible.get(row.period) ?? '0');
        out.set(row.period, rolled.vatPayable);
        runningCredit = rolled.closingCredit;
      }
      return out;
    };

    const sixMonth = runLookback('2025-12');
    const threeMonth = runLookback('2026-03');
    expect(sixMonth.get('2026-01')).toBe('10000000');
    expect(sixMonth.get('2026-02')).toBe('0');
    expect(sixMonth.get('2026-03')).toBe('0');
    expect(threeMonth.get('2026-03')).toBe(sixMonth.get('2026-03'));

    // Unsorted pre-window rows with non-deductible input VAT and zero-activity month.
    const unsortedCredit = rollOpeningVatCredit(
      [
        { period: '2026-03', inputVat: '0', outputVat: '0' },
        { period: '2026-02', inputVat: '0', outputVat: '5000000.25' },
        { period: '2026-01', inputVat: '10000000.75', outputVat: '0' },
      ],
      new Map([['2026-01', '4000000']]),
    );
    expect(unsortedCredit).toBe('1000000.5');
    expect(rollVatMonth('0', '2000000', '1000000', '5000000')).toEqual({
      vatPayable: '1000000',
      closingCredit: '0',
    });
    expect(rollVatMonth('-500', '0', '1000', '0')).toEqual({
      vatPayable: '1000',
      closingCredit: '0',
    });
  });
});

describe('close-summary-draft domain', () => {
  it('composes human-approved Email & Zalo drafts, never auto-sends, and separates internal warnings', () => {
    const res = buildCloseSummaryDraft({
      legalEntityId: ENTITY,
      period: '2026-11',
      currency: 'VND',
      companyName: 'Cong ty ABC <script>alert(1)</script> [link](https://evil.test)',
      taxCode: '0312345678',
      regimeLabel: 'TT133',
      hasData: true,
      financials: {
        revenueTotal: '500000000',
        cogsOrExpenseTotal: '320000000',
        interimProfitLoss: '180000000',
        vatPayable: '12000000',
        vatCreditCarriedForward: '0',
        pitPayable: '3000000',
        citPayable: '15000000',
        fctPayable: '0',
        totalTaxPayable: '30000000',
      },
      review: {
        periodLocked: false,
        riskBand: 'needs_review',
        hardBlockers: 1,
        highCount: 1,
        mediumCount: 2,
        filingStatus: 'not_filed',
      },
      internalWarningsVi: ['Noi bo SECRET_WARNING_DO_NOT_LEAK'],
      internalWarningsEn: ['Internal SECRET_WARNING_EN'],
    });

    expect(res.status).toBe('draft');
    expect(res.requiresHumanApproval).toBe(true);
    expect(res.autoSent).toBe(false);
    expect(res.emailSubjectVi).not.toContain('<script>');
    expect(res.emailSubjectVi).not.toContain('https://evil.test');
    expect(res.emailBodyVi).toContain('500.000.000 VND');
    expect(res.humanReviewNoticeVi).toBe(CLOSE_SUMMARY_HUMAN_REVIEW_NOTICE_VI);
    expect(res.emailBodyVi).not.toContain(CLOSE_SUMMARY_HUMAN_REVIEW_NOTICE_VI);
    expect(res.emailBodyVi).not.toContain('cảnh báo chặn');
    expect(res.zaloMessageVi).not.toContain(CLOSE_SUMMARY_HUMAN_REVIEW_NOTICE_VI);
    expect(res.zaloMessageVi).toContain('30.000.000 VND');
    expect(res.emailBodyVi).not.toContain('SECRET_WARNING_DO_NOT_LEAK');
    expect(res.zaloMessageVi).not.toContain('SECRET_WARNING_DO_NOT_LEAK');
    expect(res.internalWarningsVi).toEqual(['Noi bo SECRET_WARNING_DO_NOT_LEAK']);
    expect(res.draftSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('handles empty-org no_data honestly without fabricating zeroes', () => {
    const res = buildCloseSummaryDraft({
      legalEntityId: ENTITY,
      period: '2026-11',
      companyName: 'Cong ty Moi',
      hasData: false,
      financials: {
        revenueTotal: '999',
        cogsOrExpenseTotal: '999',
        interimProfitLoss: '0',
        vatPayable: '0',
        vatCreditCarriedForward: '0',
        pitPayable: '0',
        citPayable: '0',
        fctPayable: '0',
        totalTaxPayable: '0',
      },
      review: {
        periodLocked: false,
        riskBand: 'no_data',
        hardBlockers: 0,
        highCount: 0,
        mediumCount: 0,
        filingStatus: 'not_filed',
      },
    });

    expect(res.dataCompleteness).toBe('no_data');
    expect(res.financials.revenueTotal).toBeNull();
    expect(res.emailBodyVi).not.toContain('999');
    expect(res.emailBodyVi).toContain('chưa có dữ liệu');
  });
});
