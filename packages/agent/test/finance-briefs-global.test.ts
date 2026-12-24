// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Wave 18-3 (#12570): Ly core finance briefs and bank-candidate explanations
// under Global accounting regimes (us_gaap, uk_gaap, ifrs_sme) and decimal currencies (USD, EUR, GBP, KWD),
// alongside 100% Vietnam TT133/TT99 + VND zero-regression.
import { describe, expect, it } from 'vitest';
import {
  InboxReader,
  bankCandidatesLineFactsText,
  bankCandidatesLineInstructions,
  cashForecastFactsText,
  cashForecastInstructions,
  checkBankCandidatesLineSentence,
  checkCashForecastSentence,
  checkExpenseVarianceNotes,
  checkMonthEndSummary,
  checkOverviewSentence,
  checkStockSurplusNote,
  checkedWeeklySentences,
  deterministicMonthEndSummaryFallback,
  expenseVarianceFactsText,
  monthEndSummaryFactsText,
  monthEndSummaryInstructions,
  overviewFactsText,
  overviewInstructions,
  stockSurplusFactsText,
  stockSurplusInstructions,
  templateWeekly,
  weeklyAsk,
  weeklyFactsText,
  type BankCandidatesLineFacts,
  type CashForecastFacts,
  type ExpenseVarianceNoteFacts,
  type MonthEndSummaryFacts,
  type OverviewFacts,
  type StockSurplusFacts,
  type WeeklyFacts,
} from '../src/index.ts';

const CONFIG = { baseURL: 'http://localhost:1/v1', apiKey: null, model: 'test' };

describe('overview brief Global currency & regime parity', () => {
  const usFacts: OverviewFacts = {
    language: 'en',
    currency: 'USD',
    regime: 'us_gaap',
    figures: [
      { key: 'cash', amount: '12500.50', previous: '10000.00' },
      { key: 'profit', amount: '1850.25', previous: '2500.00' },
      { key: 'receivables', amount: '4200.75', previous: '3000.00' },
      { key: 'payables', amount: '1499.99', previous: '1499.99' },
    ],
    expenses: [
      { code: '632', amount: '3100.50', previous: '2500.00' },
      { code: '641', amount: '1400.00', previous: '1000.00' },
      { code: '642', amount: '950.25', previous: '900.00' },
      { code: '635', amount: '120.00', previous: '100.00' },
      { code: '811', amount: '75.50', previous: '50.00' },
    ],
  };

  it('uses USD and Global COA codes (1000/1010/1100/2000/5000/6100/6200/6300/7100/7900) with zero VN leaks', () => {
    const text = overviewFactsText(usFacts);
    expect(text).toContain('Cash and cash equivalents (1000, 1010)');
    expect(text).toContain('12,500.50 USD');
    expect(text).toContain('Accounts receivable (1100)');
    expect(text).toContain('Accounts payable (2000)');
    expect(text).toContain('Cost of goods sold (5000): 3,100.50 USD');
    expect(text).toContain('Selling and marketing expenses (6100)');
    expect(text).toContain('General and administrative expenses (6200, 6300)');
    expect(text).toContain('Finance and FX expenses (7100, 7150)');
    expect(text).toContain('Other expenses (7900)');
    expect(text).not.toMatch(/\bdong\b|đồng|\bVND\b|\(111|\(131|\(331|\(632|\(641|\(642|\(635|\(811/);

    const inst = overviewInstructions('en', 'USD', 'us_gaap');
    expect(inst).toContain('Use only the currency USD');
    expect(inst).toContain('1000, 1010, 1100, 2000');

    const ok = 'Profit before tax is down 26% to 1,850.25 USD while selling and marketing expenses (6100) rose 40%.';
    expect(checkOverviewSentence(usFacts, { sentence: ok })).toEqual({ kind: 'sentence', text: ok });

    // Refuses VN currency or VN account code leaks on Global orgs (including diacritic "đồng" without digits).
    expect(
      checkOverviewSentence(usFacts, { sentence: 'Profit before tax is 1,850.25 dong.' }),
    ).toEqual({ kind: 'none', code: 'FIGURES' });
    expect(
      checkOverviewSentence(usFacts, { sentence: 'Cash in đồng rose to 12,500.50 USD.' }),
    ).toEqual({ kind: 'none', code: 'FIGURES' });
    expect(
      checkOverviewSentence(usFacts, { sentence: 'Cash (111) rose to 12,500.50 USD.' }),
    ).toEqual({ kind: 'none', code: 'FIGURES' });
    expect(
      checkOverviewSentence(usFacts, { sentence: 'Profit before tax is 1,850.25 EUR.' }),
    ).toEqual({ kind: 'none', code: 'FIGURES' });

    // 3-decimal KWD rejects 1000x hallucinated figures (12.345 KWD must not pass as 12,345 KWD or 12345 KWD).
    const kwdOverview: OverviewFacts = {
      language: 'en',
      currency: 'KWD',
      regime: 'ifrs_sme',
      figures: [{ key: 'cash', amount: '12.345', previous: '10.000' }],
      expenses: [],
    };
    expect(
      checkOverviewSentence(kwdOverview, { sentence: 'Cash rose to 12.345 KWD.' }),
    ).toEqual({ kind: 'sentence', text: 'Cash rose to 12.345 KWD.' });
    expect(
      checkOverviewSentence(kwdOverview, { sentence: 'Cash rose to 12,345 KWD.' }),
    ).toEqual({ kind: 'none', code: 'FIGURES' });
    expect(
      checkOverviewSentence(kwdOverview, { sentence: 'Cash rose to 12345 KWD.' }),
    ).toEqual({ kind: 'none', code: 'FIGURES' });

    // Global regime with VND book currency still accepts grounded VND sentences (currency drives unit, regime drives COA).
    const globalVndOverview: OverviewFacts = {
      language: 'en',
      currency: 'VND',
      regime: 'ifrs_sme',
      figures: [{ key: 'cash', amount: '1500000', previous: '1000000' }],
      expenses: [],
    };
    expect(overviewFactsText(globalVndOverview)).toContain('Cash and cash equivalents (1000, 1010)');
    expect(overviewFactsText(globalVndOverview)).toContain('1,500,000 dong');
    expect(
      checkOverviewSentence(globalVndOverview, { sentence: 'Cash (1000, 1010) rose 50% to 1,500,000 dong.' }),
    ).toEqual({ kind: 'sentence', text: 'Cash (1000, 1010) rose 50% to 1,500,000 dong.' });
  });

  it('preserves 100% Vietnam TT133 + VND zero-regression', () => {
    const vnFacts: OverviewFacts = {
      language: 'vi',
      figures: [{ key: 'cash', amount: '11800000', previous: '10000000' }],
      expenses: [{ code: '641', amount: '1400000', previous: '1000000' }],
    };
    const text = overviewFactsText(vnFacts);
    expect(text).toContain('Tiền mặt và tiền gửi (111, 112) cuối kỳ: 11.800.000 đồng');
    expect(text).toContain('Chi phí bán hàng (641): 1.400.000 đồng');
  });
});

describe('cash forecast brief Global currency & regime parity', () => {
  const eurFacts: CashForecastFacts = {
    language: 'en',
    currency: 'EUR',
    regime: 'ifrs_sme',
    asOf: '2026-12-01',
    openingCash: '15000.50',
    low: { date: '2026-12-18', balance: '2450.75' },
    checkpoints: [
      { days: 30, date: '2026-12-31', balance: '4100.00', receipts: '9000.00', payments: '19900.50' },
      { days: 60, date: '2027-01-30', balance: '6200.00', receipts: '14000.00', payments: '22800.50' },
      { days: 90, date: '2027-03-01', balance: '8500.25', receipts: '20000.00', payments: '26500.25' },
    ],
    topItems: [
      { kind: 'unlinked_payable', date: '2026-12-18', amount: '8250.25' },
      { kind: 'derived_tax', date: '2026-12-15', amount: '1200.00' },
    ],
    overdueReceiptsNotCounted: '500.00',
    unlinkedReceivablesNotCounted: '300.50',
    notIncluded: ['payroll', 'tax', 'rent'],
    truncated: false,
  };

  it('uses EUR and Global COA codes (1000/1010/1100/2000) with zero VN leaks', () => {
    const text = cashForecastFactsText(eurFacts);
    expect(text).toContain('Cash and cash equivalents (1000, 1010) on 2026-12-01: 15,000.50 EUR');
    expect(text).toContain('Lowest balance on 2026-12-18: 2,450.75 EUR');
    expect(text).toContain('part of accounts payable (2000) not tied to a purchase invoice, 8,250.25 EUR');
    expect(text).toContain('estimated tax payment from the books, 1,200.00 EUR');
    expect(text).toContain('Accounts receivable (1100) not tied to a sales invoice, not counted: 300.50 EUR');
    expect(text).not.toMatch(/\bdong\b|đồng|\bVND\b|\(111|\(131|\(331|provisional CIT/i);

    const inst = cashForecastInstructions('en', 'EUR', 'ifrs_sme');
    expect(inst).toContain('Never mention Vietnamese currency units');

    const ok = 'The lowest balance is expected after the largest supplier payment, before the receipts that follow.';
    expect(checkCashForecastSentence(eurFacts, { sentence: ok })).toEqual({ kind: 'sentence', text: ok });
    expect(
      checkCashForecastSentence(eurFacts, { sentence: 'The lowest balance in dong is expected after a payment.' }),
    ).toEqual({ kind: 'none', code: 'FIGURES' });
    expect(
      checkCashForecastSentence(eurFacts, { sentence: 'The lowest balance in đồng is expected after a payment.' }),
    ).toEqual({ kind: 'none', code: 'FIGURES' });
  });
});

describe('bank-candidates-line brief Global decimal currency parity', () => {
  const usdFacts: BankCandidatesLineFacts = {
    language: 'en',
    direction: 'in',
    date: '2026-11-05',
    amount: '149.99',
    candidates: 3,
    currency: 'USD',
  };

  const kwdFacts: BankCandidatesLineFacts = {
    language: 'en',
    direction: 'out',
    date: '2026-11-05',
    amount: '12.345',
    candidates: 2,
    currency: 'KWD',
  };

  it('formats and accepts 2-decimal USD ($149.99 / 149.99 USD) and 3-decimal KWD while refusing dong/VND leaks', () => {
    const factsText = bankCandidatesLineFactsText(usdFacts);
    expect(factsText).toContain('Amount: 149.99 USD');
    expect(factsText).not.toMatch(/\bdong\b|đồng|\bVND\b/);

    const inst = bankCandidatesLineInstructions('en', 'USD');
    expect(inst).toContain('unit USD');
    expect(inst).not.toContain('unit dong');

    const okCode = 'On 05/11/2026 there are 3 candidates for 149.99 USD, so a person needs to choose.';
    expect(checkBankCandidatesLineSentence(usdFacts, { sentence: okCode })).toEqual({ kind: 'sentence', text: okCode });

    const okSymbol = 'On 05/11/2026 there are 3 candidates for $149.99, so a person needs to choose.';
    expect(checkBankCandidatesLineSentence(usdFacts, { sentence: okSymbol })).toEqual({ kind: 'sentence', text: okSymbol });

    // Refuses dong/VND or wrong currency or swapped count/amount.
    expect(
      checkBankCandidatesLineSentence(usdFacts, { sentence: 'On 05/11/2026 there are 3 candidates for 149.99 dong.' }),
    ).toEqual({ kind: 'none', code: 'FIGURES' });
    expect(
      checkBankCandidatesLineSentence(usdFacts, { sentence: 'On 05/11/2026 there are 3 candidates for 149.99 EUR.' }),
    ).toEqual({ kind: 'none', code: 'FIGURES' });
    expect(
      checkBankCandidatesLineSentence(usdFacts, { sentence: 'The amount is 3 USD and several candidates fit.' }),
    ).toEqual({ kind: 'none', code: 'BINDING' });
    expect(
      checkBankCandidatesLineSentence(usdFacts, { sentence: 'There are 149.99 candidates for this line.' }),
    ).toEqual({ kind: 'none', code: 'BINDING' });

    // 3-decimal KWD
    expect(bankCandidatesLineFactsText(kwdFacts)).toContain('Amount: 12.345 KWD');
    const okKwd = 'Money out on 05/11/2026 has 2 candidates for 12.345 KWD, so a person needs to choose.';
    expect(checkBankCandidatesLineSentence(kwdFacts, { sentence: okKwd })).toEqual({ kind: 'sentence', text: okKwd });
  });
});

describe('month-end-summary brief Global regime parity', () => {
  const globalFacts: MonthEndSummaryFacts = {
    language: 'en',
    regime: 'us_gaap',
    currency: 'USD',
    riskBand: 'needs_review',
    riskScore: 78,
    severityCounts: { high: 2, medium: 1, low: 0, hardBlockers: 1 },
    openPairs: [
      { code: 'bank_cash_arap', severity: 'high', hardBlocker: true },
      { code: 'stock_ledger', severity: 'high', hardBlocker: false },
      { code: 'cit_deductibility_provisional', severity: 'medium', hardBlocker: false },
    ],
    filingStatus: 'not_filed',
    pnlSummary: {
      netRevenueChangePct: '10.50',
      grossMarginPct: '41.20',
      grossMarginDeltaBps: '60',
      topChannelCode: 'direct_b2b',
      topChannelSharePct: '65.00',
    },
  };

  it('grounds Global accounts (1000/1010/1100/2000/1200/5000) and drops VN Decree 132, Circular 96, 80% provisional CIT, and eTax', () => {
    expect(monthEndSummaryFactsText(globalFacts)).toContain('Regime: us_gaap');

    const inst = monthEndSummaryInstructions('en', 'us_gaap');
    expect(inst).not.toContain('Vietnamese SME');
    expect(inst).toContain('1000, 1010, 1100, 2000, 1200, 5000');

    const fb = deterministicMonthEndSummaryFallback(globalFacts);
    const fbBlob = JSON.stringify(fb);
    expect(fbBlob).toContain('1010');
    expect(fbBlob).toContain('1000');
    expect(fbBlob).toContain('1100/2000');
    expect(fbBlob).toContain('1200');
    expect(fbBlob).toContain('5000');
    expect(fbBlob).not.toMatch(/Decree 132|Circular 96|80%|01\/GTGT|eTax|HTKK|\b111\b|\b131\b|\b331\b|\b133\b|\b3331\b|\b156\b|\b632\b/);

    // Valid Global output accepted (including deterministic fallback).
    expect(checkMonthEndSummary(globalFacts, fb)).toMatchObject({ kind: 'summary' });

    // Refuses VN codes & VN statutory terms on Global regimes.
    expect(
      checkMonthEndSummary(globalFacts, {
        summary: 'Consider reviewing 131 and 331 balances for score 78/100.',
        topActions: [{ actionKey: 'bank_cash_arap', reason: 'Review 111 cash balance.' }],
      }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });
    expect(
      checkMonthEndSummary(globalFacts, {
        summary: 'Consider reviewing Decree 132 and Circular 96 compliance for score 78/100.',
        topActions: [{ actionKey: 'cit_deductibility_provisional', reason: 'Check 80% provisional CIT.' }],
      }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });
    expect(
      checkMonthEndSummary(globalFacts, {
        summary: 'Consider reviewing open items before submitting on eTax for score 78/100.',
        topActions: [{ actionKey: 'bank_cash_arap', reason: 'Reconcile 1010 bank statement.' }],
      }),
    ).toEqual({ kind: 'none', code: 'FORMAT' });
    expect(
      checkMonthEndSummary(
        { ...globalFacts, riskScore: 80 },
        {
          summary: 'Consider reviewing 80% provisional CIT compliance for score 80/100.',
          topActions: [{ actionKey: 'bank_cash_arap', reason: 'Reconcile 1010 bank statement.' }],
        },
      ),
    ).toEqual({ kind: 'none', code: 'FORMAT' });
  });

  it('preserves VN TT133/TT99 fallback wording and account grounding', () => {
    const vnFacts: MonthEndSummaryFacts = {
      ...globalFacts,
      language: 'vi',
      regime: 'tt133',
      currency: undefined,
    };
    const fb = deterministicMonthEndSummaryFallback(vnFacts);
    expect(JSON.stringify(fb)).toContain('111');
    expect(JSON.stringify(fb)).toContain('131/331');
    expect(JSON.stringify(fb)).toContain('156/632');
    expect(JSON.stringify(fb)).toContain('Nghị định 132');
  });
});

describe('expense-variance brief Global COA parity', () => {
  it('labels Global expense codes 5000/6100/6200/6300/7100/7150/7900/8000 cleanly alongside VN codes', () => {
    const globalFacts: ExpenseVarianceNoteFacts = {
      language: 'en',
      regime: 'us_gaap',
      lines: [
        { expenseKind: '5000', direction: 'up', against: 'previous', isNew: false, contributors: [{ kind: 'supplier', sourceKind: 'invoice', vouchers: 'single' }] },
        { expenseKind: '6100', direction: 'up', against: 'average', isNew: false, contributors: [{ kind: 'supplier', sourceKind: 'invoice', vouchers: 'several' }] },
        { expenseKind: '6200', direction: 'down', against: 'previous', isNew: false, contributors: [{ kind: 'voucher', sourceKind: 'manual', vouchers: 'none' }] },
        { expenseKind: '6300', direction: 'up', against: 'previous', isNew: true, contributors: [{ kind: 'voucher', sourceKind: 'cash_bank', vouchers: 'single' }] },
        { expenseKind: '7100', direction: 'up', against: 'previous', isNew: false, contributors: [{ kind: 'voucher', sourceKind: 'cash_bank', vouchers: 'single' }] },
        { expenseKind: '7900', direction: 'down', against: 'average', isNew: false, contributors: [{ kind: 'voucher', sourceKind: 'other', vouchers: 'none' }] },
      ],
    };
    const text = expenseVarianceFactsText(globalFacts);
    expect(text).toContain('Row 1: cost of goods sold;');
    expect(text).toContain('Row 2: selling expenses;');
    expect(text).toContain('Row 3: administrative expenses;');
    expect(text).toContain('Row 4: other operating expenses;');
    expect(text).toContain('Row 5: finance expenses;');
    expect(text).toContain('Row 6: other expenses;');
    expect(text.replace(/Row \d+:/g, '')).not.toMatch(/\d/);

    expect(
      checkExpenseVarianceNotes(globalFacts, {
        notes: [
          { row: 1, text: 'Possibly a single invoice from a supplier explains why this cost went up.' },
          { row: 2, text: 'Possibly higher dong spend explains why this cost went up.' },
          { row: 3, text: 'Possibly lower đồng spend explains why this cost fell.' },
        ],
      }),
    ).toEqual({
      kind: 'notes',
      notes: [{ row: 1, text: 'Possibly a single invoice from a supplier explains why this cost went up.' }],
    });
  });
});

describe('stock-surplus-note brief Global COA & currency parity', () => {
  const globalFacts: StockSurplusFacts = {
    language: 'en',
    currency: 'USD',
    regime: 'uk_gaap',
    countDate: '2026-09-30',
    items: [{ name: 'Cotton T-Shirt', quantity: '3', unit: 'pcs' }],
    moreItems: 0,
    total: '249.50',
    supplier: { name: 'Northwind Apparel', lastReceived: '2026-09-12' },
  };

  it('grounds Global 4900/2390/2000 and USD while refusing VN 711/3388/331 or dong leaks', () => {
    const text = stockSurplusFactsText(globalFacts);
    expect(text).toContain('Value of the surplus: 249.50 USD');
    expect(text).toContain('4900 (other income)');
    expect(text).toContain('2390 (other payables / suspense');
    expect(text).toContain('2000 (accounts payable to a supplier');
    expect(text).not.toMatch(/\bdong\b|đồng|\b711\b|\b3388\b|\b331\b|\b3381\b/);

    const inst = stockSurplusInstructions('en', 'USD', 'uk_gaap');
    expect(inst).not.toContain('in Vietnam');
    expect(inst).toContain('account 2390');
    expect(inst).toContain('4900 is other income');
    expect(inst).toContain('Use only the currency USD');

    const ok =
      'The surplus worth 249.50 USD waits on 2390: 4900 is other income, 2390 is other payables when owner is unknown, and 2000 is accounts payable to a supplier.';
    expect(checkStockSurplusNote(globalFacts, { sentence: ok })).toEqual({ kind: 'sentence', text: ok });

    // Refuses swapped Global account meanings.
    expect(
      checkStockSurplusNote(globalFacts, { sentence: 'The surplus worth 249.50 USD: 4900 is accounts payable to a supplier.' }),
    ).toEqual({ kind: 'none', code: 'BINDING' });
    expect(
      checkStockSurplusNote(globalFacts, { sentence: 'The surplus worth 249.50 USD: 2000 is other income.' }),
    ).toEqual({ kind: 'none', code: 'BINDING' });

    // Refuses VN account codes or dong.
    expect(
      checkStockSurplusNote(globalFacts, { sentence: 'The surplus worth 249.50 USD: 711 is other income.' }),
    ).toEqual({ kind: 'none', code: 'FIGURES' });
    expect(
      checkStockSurplusNote(globalFacts, { sentence: 'The surplus worth 249.50 dong.' }),
    ).toEqual({ kind: 'none', code: 'FIGURES' });

    // Refuses 1000x hallucinated KWD figure on 3-decimal stock surplus.
    const kwdSurplus: StockSurplusFacts = { ...globalFacts, currency: 'KWD', total: '12.345' };
    expect(
      checkStockSurplusNote(kwdSurplus, { sentence: 'The surplus worth 12.345 KWD waits on 2390: 4900 is other income.' }),
    ).toMatchObject({ kind: 'sentence' });
    expect(
      checkStockSurplusNote(kwdSurplus, { sentence: 'The surplus worth 12,345 KWD waits on 2390.' }),
    ).toEqual({ kind: 'none', code: 'FIGURES' });
  });
});

describe('weekly brief Global currency & regime parity', () => {
  const globalWeekly: WeeklyFacts = {
    language: 'en',
    currency: 'EUR',
    regime: 'ifrs_sme',
    deals: { won: { count: 2, amount: '3450.50' }, open: 5 },
    money: {
      cash: { amount: '15250.75', previous: '14000.25' },
      receivables: { amount: '4100.00', previous: '4600.50' },
      payables: { amount: '1200.00', previous: '1200.00' },
      flows: { in: '2500.50', out: '1250.00' },
    },
    tasks: { late: 1, done: 3 },
    posts: { published: 2 },
  };

  it('uses EUR and Global codes (1000/1010/1100/2000) in facts, AI-off template, and sentence guard', () => {
    const text = weeklyFactsText(globalWeekly);
    expect(text).toContain('worth 3,450.50 EUR in all');
    expect(text).toContain('Cash and cash equivalents (1000, 1010) now: 15,250.75 EUR (7 days ago: 14,000.25 EUR); up 1,250.50 EUR');
    expect(text).toContain('Accounts receivable (1100) now: 4,100.00 EUR (7 days ago: 4,600.50 EUR); down 500.50 EUR');
    expect(text).toContain('Accounts payable (2000) now: 1,200.00 EUR');
    expect(text).toContain('Cash received in the last 7 days (1000, 1010): 2,500.50 EUR; cash paid out in the last 7 days (1000, 1010): 1,250.00 EUR');
    expect(text).not.toMatch(/\bdong\b|đồng|\bVND\b|\(111|\(131|\(331/);

    const tpl = templateWeekly(globalWeekly);
    expect(tpl.join(' ')).toContain('3,450.50 EUR');
    expect(tpl.join(' ')).toContain('15,250.75 EUR (up 1,250.50 EUR)');
    expect(tpl.join(' ')).not.toMatch(/\bdong\b|đồng|\bVND\b/);
    expect(checkedWeeklySentences(tpl, globalWeekly)).toEqual({ kept: tpl, dropped: 0 });

    const { system } = weeklyAsk(globalWeekly);
    expect(system).toContain('Use only the currency EUR');
    expect(system).toContain('1000, 1010, 1100, 2000');

    // Drops dong/VND or VN account code leaks.
    const checked = checkedWeeklySentences(
      [
        'In the last 7 days 2 deals were won, worth 3,450.50 EUR.',
        'Cash rose by 1,250.50 dong.',
        'Receivables (131) fell by 500.50 EUR.',
      ],
      globalWeekly,
    );
    expect(checked.kept).toEqual(['In the last 7 days 2 deals were won, worth 3,450.50 EUR.']);
    expect(checked.dropped).toBe(2);

    // Refuses 1000x hallucinated 3-decimal KWD figure in weekly sentences.
    const kwdWeekly: WeeklyFacts = {
      ...globalWeekly,
      currency: 'KWD',
      deals: { won: { count: 1, amount: '12.345' }, open: 1 },
      money: null,
    };
    expect(checkedWeeklySentences(['In the last 7 days 1 deal was won, worth 12.345 KWD.'], kwdWeekly).kept).toHaveLength(1);
    expect(checkedWeeklySentences(['In the last 7 days 1 deal was won, worth 12,345 KWD.'], kwdWeekly).kept).toEqual([]);
  });
});

describe('InboxReader passes currency and regime into brief instructions', () => {
  it('propagates Global currency and regime across all 5 InboxReader finance brief methods', async () => {
    const systems: string[] = [];
    const reader = new InboxReader(CONFIG, {
      overview: async ({ system }) => {
        systems.push(system);
        return { output: { sentence: 'Cash rose 25% to 12,500.50 USD.' }, usage: { inputTokens: 1, outputTokens: 1 } };
      },
      cashForecast: async ({ system }) => {
        systems.push(system);
        return { output: { sentence: 'The lowest balance is expected after the largest payment.' }, usage: { inputTokens: 1, outputTokens: 1 } };
      },
      bankCandidatesLine: async ({ system }) => {
        systems.push(system);
        return { output: { sentence: 'On 05/11/2026 there are 2 candidates for 149.99 USD, so a person needs to choose.' }, usage: { inputTokens: 1, outputTokens: 1 } };
      },
      monthEndSummary: async ({ system }) => {
        systems.push(system);
        return {
          output: {
            summary: 'Month-end review score is 90/100. Consider reviewing open items before locking.',
            topActions: [{ actionKey: 'lock_period', reason: 'Consider locking once review completes.' }],
          },
          usage: { inputTokens: 1, outputTokens: 1 },
        };
      },
      stockSurplus: async ({ system }) => {
        systems.push(system);
        return { output: { sentence: 'The surplus worth 249.50 USD waits on 2390: 4900 is other income.' }, usage: { inputTokens: 1, outputTokens: 1 } };
      },
    });

    await reader.overviewSentence({
      language: 'en',
      currency: 'USD',
      regime: 'us_gaap',
      figures: [{ key: 'cash', amount: '12500.50', previous: '10000.00' }],
      expenses: [],
    });
    await reader.cashForecastSentence({
      language: 'en',
      currency: 'EUR',
      regime: 'ifrs_sme',
      asOf: '2026-12-01',
      openingCash: '1000.00',
      low: { date: '2026-12-10', balance: '500.00' },
      checkpoints: [{ days: 30, date: '2026-12-31', balance: '500.00', receipts: '0', payments: '500.00' }],
      topItems: [],
      overdueReceiptsNotCounted: '0',
      unlinkedReceivablesNotCounted: '0',
      notIncluded: ['payroll'],
      truncated: false,
    });
    await reader.bankCandidatesLineSentence({
      language: 'en',
      direction: 'in',
      date: '2026-11-05',
      amount: '149.99',
      candidates: 2,
      currency: 'USD',
    });
    await reader.monthEndSummary({
      language: 'en',
      regime: 'us_gaap',
      currency: 'USD',
      riskBand: 'low_risk',
      riskScore: 90,
      severityCounts: { high: 0, medium: 0, low: 0, hardBlockers: 0 },
      openPairs: [],
      filingStatus: 'filed',
      pnlSummary: {
        netRevenueChangePct: null,
        grossMarginPct: null,
        grossMarginDeltaBps: null,
        topChannelCode: null,
        topChannelSharePct: null,
      },
    });
    await reader.stockSurplusNote({
      language: 'en',
      currency: 'USD',
      regime: 'us_gaap',
      countDate: '2026-09-30',
      items: [{ name: 'Widget', quantity: '2', unit: 'pcs' }],
      moreItems: 0,
      total: '249.50',
      supplier: null,
    });

    expect(systems).toHaveLength(5);
    expect(systems[0]).toContain('Use only the currency USD');
    expect(systems[1]).toContain('Never mention Vietnamese currency units');
    expect(systems[2]).toContain('unit USD');
    expect(systems[3]).toContain('1000, 1010, 1100, 2000, 1200, 5000');
    expect(systems[4]).toContain('4900 is other income');
  });
});
