// SPDX-License-Identifier: AGPL-3.0-only
// Kernel API-side regression tests for Wave 18-3 (#12570):
// - Unblocks decimal bank-candidate explanations ($149.99 USD, 845.25 EUR, 12.345 KWD) via CURRENCY_MINOR_UNITS
// - Still rejects fractional zero-decimal currencies (VND/JPY/KRW) and excess decimal precision
// - Cleanly propagates bookCurrency and Global accounting regimes (us_gaap, uk_gaap, ifrs_sme)
//   across overview, cash forecast, month-end summary, expense variance, stock surplus, and weekly briefs.
import { describe, expect, it } from 'vitest';
import type {
  BankCandidatesLineFacts,
  CashForecastFacts,
  OverviewFacts,
  StockSurplusFacts,
  WeeklyFacts,
} from '@ludy/agent';
import type {
  BankLineCandidate,
  BankLineVoucher,
  CashForecast,
  ExpenseVarianceLine,
  FinanceExpenseVariance,
  FinanceOverview,
  OverviewFigure,
  StockSurplusSource,
  WeeklyFigures,
} from '@ludy/kernel-contract';
import type { ManagerialPnlReport, TaxRiskAuditReport } from '@ludy/mod-finance';
import { DraftBudget, type DraftTicket } from '../src/ai-draft-limit.ts';
import {
  bankCandidatesLineAi,
  bankCandidatesLineFacts,
  explainBankCandidatesLine,
} from '../src/finance-bank-candidates-line-ai.ts';
import {
  cashForecastAi,
  cashForecastFacts,
  explainCashForecast,
} from '../src/finance-cash-forecast-ai.ts';
import {
  expenseVarianceFacts,
  expenseVarianceGroup,
} from '../src/finance-expense-variance-ai.ts';
import {
  buildMonthEndSummaryFacts,
  explainMonthEndSummary,
  monthEndSummaryAi,
} from '../src/finance-month-end-summary-ai.ts';
import {
  explainOverview,
  overviewAi,
  overviewFacts,
} from '../src/finance-overview-ai.ts';
import {
  explainSurplus,
  stockSurplusAi,
  stockSurplusFacts,
} from '../src/stock-surplus-ai.ts';
import { weeklyAnswer, weeklyFactsOf } from '../src/today-weekly.ts';

const ORG = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const ENTITY = '0192f0aa-1111-7222-8333-944445555777';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const candidate = (n: number): BankLineCandidate => ({
  party: { id: id(n), name: `Customer ${n}`, taxCode: null },
  reason: 'balance',
});

const bankRead = (amount: string): BankLineVoucher => ({
  bankAccount: '1010',
  line: {
    id: id(1),
    date: '2026-11-05',
    description: 'Wire transfer',
    amount,
    balance: null,
    reference: null,
    ambiguous: false,
    importId: id(2),
    state: { status: 'open' },
  },
  voucher: null,
  suggested: null,
  candidates: [candidate(10), candidate(11)],
});

describe('finance-bank-candidates-line-ai Global decimal currency support', () => {
  it('unblocks 2-decimal USD/EUR/GBP/SGD and 3-decimal KWD/BHD while keeping VND/JPY/KRW whole-unit strict', () => {
    expect(bankCandidatesLineFacts(bankRead('149.99'), 'en', 'USD')).toEqual({
      language: 'en',
      direction: 'in',
      date: '2026-11-05',
      amount: '149.99',
      candidates: 2,
      currency: 'USD',
    });
    expect(bankCandidatesLineFacts(bankRead('-845.5'), 'en', 'EUR')).toEqual({
      language: 'en',
      direction: 'out',
      date: '2026-11-05',
      amount: '845.50',
      candidates: 2,
      currency: 'EUR',
    });
    expect(bankCandidatesLineFacts(bankRead('12.345'), 'en', 'KWD')).toEqual({
      language: 'en',
      direction: 'in',
      date: '2026-11-05',
      amount: '12.345',
      candidates: 2,
      currency: 'KWD',
    });

    // Excess decimal precision rejected per CURRENCY_MINOR_UNITS.
    expect(bankCandidatesLineFacts(bankRead('149.999'), 'en', 'USD')).toBeNull();
    expect(bankCandidatesLineFacts(bankRead('12.3456'), 'en', 'KWD')).toBeNull();
    expect(bankCandidatesLineFacts(bankRead('4500000.50'), 'vi', 'VND')).toBeNull();
    expect(bankCandidatesLineFacts(bankRead('1500.5'), 'en', 'JPY')).toBeNull();
    expect(bankCandidatesLineFacts(bankRead('25000.25'), 'en', 'KRW')).toBeNull();
    expect(bankCandidatesLineFacts(bankRead('0.00'), 'en', 'USD')).toBeNull();

    // Whole VND preserves exact legacy object shape (no redundant currency key).
    expect(bankCandidatesLineFacts(bankRead('4500000'), 'vi', 'VND')).toEqual({
      language: 'vi',
      direction: 'in',
      date: '2026-11-05',
      amount: '4500000',
      candidates: 2,
    });
  });

  it('propagates bookCurrency to reader and separates cache entries by currency', async () => {
    const asked: BankCandidatesLineFacts[] = [];
    const ai = bankCandidatesLineAi(
      {
        bankCandidatesLineSentence: async (facts) => {
          asked.push(facts);
          return {
            kind: 'sentence',
            text: `On 05/11/2026 there are 2 candidates for ${facts.amount} ${facts.currency ?? 'dong'}, so a person needs to choose.`,
          };
        },
      },
      new DraftBudget(),
    );

    const usd = await explainBankCandidatesLine(ai, ORG, USER, bankRead('149.99'), 'en', () => 1000, 'USD');
    expect(usd).toEqual({
      ai: 'used',
      text: 'On 05/11/2026 there are 2 candidates for 149.99 USD, so a person needs to choose.',
    });
    const eur = await explainBankCandidatesLine(ai, ORG, USER, bankRead('149.99'), 'en', () => 1001, 'EUR');
    expect(eur).toEqual({
      ai: 'used',
      text: 'On 05/11/2026 there are 2 candidates for 149.99 EUR, so a person needs to choose.',
    });
    expect(asked).toHaveLength(2);
    expect(asked[0]?.currency).toBe('USD');
    expect(asked[1]?.currency).toBe('EUR');
  });
});

describe('finance-overview-ai & finance-cash-forecast-ai Global currency/regime propagation', () => {
  const figure = (amount: string, previous: string): OverviewFigure => ({
    amount,
    previous,
    change: '0',
    changePercent: null,
  });

  it('propagates currency and regime through explainOverview', async () => {
    const overview: FinanceOverview = {
      range: 'last_30_days',
      from: '2026-10-06',
      to: '2026-11-04',
      previousFrom: '2026-09-06',
      previousTo: '2026-10-05',
      comparison: 'days',
      empty: false,
      cash: figure('12500.50', '10000.00'),
      profit: figure('1850.25', '2500.00'),
      receivables: figure('0', '0'),
      payables: figure('0', '0'),
      months: [],
      expenses: [{ group: '641', amount: '1400.00', previous: '1000.00', percent: '100.0' }],
      unmapped: 0,
    };
    const facts = overviewFacts(overview, 'en', { currency: 'USD', regime: 'us_gaap' });
    expect(facts.currency).toBe('USD');
    expect(facts.regime).toBe('us_gaap');

    const asked: OverviewFacts[] = [];
    const ai = overviewAi(
      {
        overviewSentence: async (f) => {
          asked.push(f);
          return { kind: 'sentence', text: 'Cash rose to 12,500.50 USD.' };
        },
      },
      new DraftBudget(),
    );
    const res = await explainOverview(ai, ORG, USER, overview, 'en', () => 1000, {
      currency: 'USD',
      regime: 'us_gaap',
    });
    expect(res).toEqual({ ai: 'used', text: 'Cash rose to 12,500.50 USD.' });
    expect(asked[0]?.currency).toBe('USD');
    expect(asked[0]?.regime).toBe('us_gaap');
  });

  it('propagates currency and regime through explainCashForecast', async () => {
    const day = (n: number) => new Date(Date.UTC(2026, 11, 1 + n)).toISOString().slice(0, 10);
    const forecast: CashForecast = {
      legalEntityId: ENTITY,
      asOf: '2026-12-01',
      openingCash: '15000.50',
      empty: false,
      series: Array.from({ length: 91 }, (_, i) => ({ date: day(i), balance: '15000.50' })),
      checkpoints: [
        { days: 30, date: day(30), balance: '4100.00', receipts: '9000.00', payments: '19900.50' },
        { days: 60, date: day(60), balance: '6200.00', receipts: '14000.00', payments: '22800.50' },
        { days: 90, date: day(90), balance: '8500.25', receipts: '20000.00', payments: '26500.25' },
      ],
      low: { date: '2026-12-18', balance: '2450.75' },
      topItems: [{ kind: 'payable', date: '2026-12-18', amount: '8250.25' }],
      overdueReceiptsNotCounted: '0',
      unlinkedReceivablesNotCounted: '0',
      payableTermsDays: 30,
      notIncluded: ['payroll', 'tax'],
      taxMarkers: [],
      taxEstimates: [],
      includeTaxEstimates: true,
      truncated: false,
    };

    const facts = cashForecastFacts(forecast, 'en', { currency: 'EUR', regime: 'ifrs_sme' });
    expect(facts.currency).toBe('EUR');
    expect(facts.regime).toBe('ifrs_sme');

    const asked: CashForecastFacts[] = [];
    const ai = cashForecastAi(
      {
        cashForecastSentence: async (f) => {
          asked.push(f);
          return { kind: 'sentence', text: 'The lowest balance is expected after the largest payment.' };
        },
      },
      new DraftBudget(),
    );
    const res = await explainCashForecast(ai, ORG, USER, forecast, 'en', () => 1000, {
      currency: 'EUR',
      regime: 'ifrs_sme',
    });
    expect(res).toEqual({ ai: 'used', text: 'The lowest balance is expected after the largest payment.' });
    expect(asked[0]?.currency).toBe('EUR');
    expect(asked[0]?.regime).toBe('ifrs_sme');
  });
});

describe('finance-month-end-summary-ai, expense-variance-ai, stock-surplus-ai & today-weekly Global parity', () => {
  it('propagates Global regime into month-end summary AI-off fallback without VN Decree 132/Circular 96/111/131/331 leaks', async () => {
    const audit: TaxRiskAuditReport = {
      month: '2026-10',
      legalEntityId: ENTITY,
      regime: 'tt133',
      score: 75,
      riskBand: 'needs_review',
      counts: { high: 1, medium: 1, low: 0, hardBlockers: 1 },
      pairs: [
        {
          key: 'bank_cash_arap',
          status: 'finding',
          highestSeverity: 'high',
          findings: [
            {
              code: 'bank_unreconciled',
              pair: 'bank_cash_arap',
              severity: 'high',
              hardBlocker: true,
              count: 1,
              amount: null,
            },
          ],
        },
        {
          key: 'cit_deductibility_provisional',
          status: 'finding',
          highestSeverity: 'medium',
          findings: [
            {
              code: 'cit_review',
              pair: 'cit_deductibility_provisional',
              severity: 'medium',
              hardBlocker: false,
              count: 1,
              amount: null,
            },
          ],
        },
      ],
      findings: [],
    };
    const pnl: ManagerialPnlReport = {
      month: '2026-10',
      legalEntityId: ENTITY,
      regime: 'tt133',
      stockClosePending: false,
      summary: {
        grossRevenue: '0',
        revenueDeductions: '0',
        netRevenue: '0',
        cogs: '0',
        grossProfit: '0',
        grossMarginPct: null,
        sellingExpenses: '0',
        adminExpenses: '0',
        operatingExpenses: '0',
        operatingContribution: '0',
        operatingContributionLabel: 'Operating contribution',
        operatingContributionMarginPct: null,
      },
      comparison: null,
      byChannel: [],
      bySku: [],
      byCustomer: [],
    };

    const built = buildMonthEndSummaryFacts(audit, pnl, 'not_filed', 'en', {
      regime: 'us_gaap',
      currency: 'USD',
    });
    expect(built.regime).toBe('us_gaap');
    expect(built.currency).toBe('USD');

    const offRes = await explainMonthEndSummary(
      monthEndSummaryAi(null, new DraftBudget()),
      ORG,
      USER,
      audit,
      pnl,
      'not_filed',
      'en',
      () => 1000,
      { regime: 'us_gaap', currency: 'USD' },
    );
    expect(offRes.ai).toBe('off');
    expect(offRes.fallback).toBe(true);
    const blob = JSON.stringify(offRes);
    expect(blob).toContain('1010');
    expect(blob).toContain('1100/2000');
    expect(blob).not.toMatch(/Decree 132|Circular 96|80%|eTax|HTKK|\b111\b|\b131\b|\b331\b/);
  });

  it('keeps 4-digit Global expense group codes on us_gaap/uk_gaap/ifrs_sme while preserving TT133/TT99 grouping', () => {
    expect(expenseVarianceGroup('5000', 'us_gaap')).toBe('5000');
    expect(expenseVarianceGroup('6100', 'us_gaap')).toBe('6100');
    expect(expenseVarianceGroup('6200', 'uk_gaap')).toBe('6200');
    expect(expenseVarianceGroup('6300', 'ifrs_sme')).toBe('6300');
    expect(expenseVarianceGroup('7100', 'ifrs_sme')).toBe('7100');
    expect(expenseVarianceGroup('7900', 'us_gaap')).toBe('7900');
    expect(expenseVarianceGroup('6421', 'tt133')).toBe('641');
    expect(expenseVarianceGroup('6422', 'tt133')).toBe('642');

    const makeLine = (code: string): ExpenseVarianceLine => ({
      code,
      name: 'Expense',
      amount: '1200.50',
      previous: { basis: '400.00', change: '800.50', percent: '200.1', flagged: true },
      average: { basis: '400.00', change: '800.50', percent: '200.1', flagged: true },
      direction: 'up',
      against: 'previous',
      isNew: false,
      vouchers: 1,
      contributors: [],
    });
    const variance: FinanceExpenseVariance = {
      month: '2026-07',
      legalEntityId: ENTITY,
      regime: 'us_gaap',
      chartVersion: '2026.1',
      thresholds: { amount: '200', percent: '30' },
      booksStart: '2026-01-01',
      previousMonth: '2026-06',
      averageMonths: ['2026-04', '2026-05', '2026-06'],
      missing: { previous: false, average: false },
      empty: false,
      lines: [makeLine('5000'), makeLine('6100'), makeLine('7900')],
      moreFlagged: 0,
    };
    const { facts, codes } = expenseVarianceFacts(variance, 'en');
    expect(codes).toEqual(['5000', '6100', '7900']);
    expect(facts.regime).toBe('us_gaap');
    expect(facts.lines.map((l) => l.expenseKind)).toEqual(['5000', '6100', '7900']);
  });

  it('propagates currency and regime through stockSurplusFacts/explainSurplus and weeklyFactsOf/weeklyAnswer', async () => {
    const source: StockSurplusSource = {
      countId: id(5),
      countDate: '2026-09-30',
      total: '249.50',
      items: [{ name: 'Widget', quantity: '2', unit: 'pcs', value: '249.50' }],
      moreItems: 0,
      supplier: null,
      manualEntry: false,
      voucherId: null,
      proposalId: null,
    };
    const sFacts = stockSurplusFacts(source, 'en', { currency: 'USD', regime: 'us_gaap' });
    expect(sFacts.currency).toBe('USD');
    expect(sFacts.regime).toBe('us_gaap');

    const askedSurplus: StockSurplusFacts[] = [];
    const sAi = stockSurplusAi(
      {
        stockSurplusNote: async (f) => {
          askedSurplus.push(f);
          return { kind: 'sentence', text: 'The surplus worth 249.50 USD waits on 2390.' };
        },
      },
      new DraftBudget(),
    );
    const sRes = await explainSurplus(sAi, ORG, USER, source, 'en', () => 1000, {
      currency: 'USD',
      regime: 'us_gaap',
    });
    expect(sRes.ai).toBe('used');
    expect(askedSurplus[0]?.currency).toBe('USD');
    expect(askedSurplus[0]?.regime).toBe('us_gaap');

    const figures: WeeklyFigures = {
      from: '2026-11-10',
      to: '2026-11-16',
      before: '2026-11-09',
      deals: { won: { count: 2, amount: '3450.50' }, open: 4 },
      money: {
        cash: { amount: '15250.75', previous: '14000.25' },
        receivables: { amount: '4100.00', previous: '4100.00' },
        payables: { amount: '1200.00', previous: '1200.00' },
        flows: { in: '2500.50', out: '1250.00' },
      },
      tasks: { late: 1, done: 3 },
      posts: { published: 2 },
    };
    const wFacts = weeklyFactsOf(figures, 'en', { currency: 'EUR', regime: 'ifrs_sme' });
    expect(wFacts.currency).toBe('EUR');
    expect(wFacts.regime).toBe('ifrs_sme');

    const take = (): DraftTicket => ({ allowed: true, release: () => {} });
    const offWeekly = await weeklyAnswer(figures, 'en', undefined, take, {
      currency: 'EUR',
      regime: 'ifrs_sme',
    });
    expect(offWeekly.writtenBy).toBe('template');
    expect(offWeekly.sentences.join(' ')).toContain('3,450.50 EUR');
    expect(offWeekly.sentences.join(' ')).toContain('15,250.75 EUR (up 1,250.50 EUR)');
    expect(offWeekly.sentences.join(' ')).not.toMatch(/\bdong\b|đồng|\bVND\b/);

    let seenWeekly: WeeklyFacts | undefined;
    await weeklyAnswer(
      figures,
      'en',
      async (f) => {
        seenWeekly = f;
        return { sentences: ['In the last 7 days 2 deals were won.'], writtenBy: 'vy', final: true };
      },
      take,
      { currency: 'EUR', regime: 'ifrs_sme' },
    );
    expect(seenWeekly?.currency).toBe('EUR');
    expect(seenWeekly?.regime).toBe('ifrs_sme');
  });
});
