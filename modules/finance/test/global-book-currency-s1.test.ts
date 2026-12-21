// SPDX-License-Identifier: AGPL-3.0-only
// Multi-currency Slice 1 unit tests (#11182, Refs #11177): verifies book-currency helper, broadened contract schemas,
// minor-unit scaling across USD (2), EUR (2), JPY (0), KWD (3), CLF (4), and VND (0, preserving 100% zero regression
// and AMOUNT_SCALE fractional-dong rejection). All money arithmetic uses decimal.js (@ludy/l10n-vn).
import { describe, expect, it } from 'vitest';
import {
  CURRENCY_MINOR_UNITS as CONTRACT_CURRENCY_MINOR_UNITS,
  zAdvanceRequestProposalPayload,
  zEmployeeAdvanceView,
  zFinancialStatements,
  zFxRevaluationInput,
  zInboxAdvanceRequestPreview,
  zJournalAmount,
  zOpeningBalancePreview,
  zOpeningInvoiceReplace,
  zRecurringSalesInvoiceCreateInput,
  zRecurringSalesInvoiceUpdateInput,
  zVoucherAmount,
} from '@ludy/kernel-contract';
import { DomainError } from '@ludy/kernel-runtime';
import { checkInvoice, money, roundInvoiceToBookCurrency, sum, type ParsedInvoice } from '@ludy/l10n-vn';
import {
  CURRENCY_MINOR_UNITS,
  assertBookAmount,
  minorUnitStep,
  orgBookCurrency,
  orgLocale,
  roundBookAmount,
} from '../src/book-currency.ts';
import { buildB03Direct, classifyB03EntryContributions, type CashFlowEntry } from '../src/domain/b03-cash-flow.ts';
import { buildBadDebtProvision } from '../src/domain/bad-debt-provision.ts';
import { voucherTitle } from '../src/domain/cash-voucher.ts';
import { monthAmount } from '../src/domain/depreciation.ts';
import { buildExpenseBudgets } from '../src/domain/expense-budgets.ts';
import { averageOf, buildExpenseVariance } from '../src/domain/expense-variance.ts';
import { summarizeFixedAssets } from '../src/domain/fixed-assets-summary.ts';
import {
  computeFxSettlement,
  convertInvoice,
  FX_GAIN_ACCOUNT,
  FX_LOSS_ACCOUNT,
  FxSettlementError,
  toBookAmount,
  toDong,
} from '../src/domain/foreign-currency.ts';
import { normalizeCurrencyCode } from '../src/domain/fx-rate-hub.ts';
import { buildFxRevaluation, revalue } from '../src/domain/fx-revaluation.ts';
import { buildInventoryHealthWorkbench } from '../src/domain/inventory-health.ts';
import { journalVoucherTitle } from '../src/domain/journal-voucher.ts';
import { checkOpeningBalance, parseOpeningAmount, type OpeningChartAccount } from '../src/domain/opening-balance.ts';
import { buildOverview, overviewPeriods } from '../src/domain/overview.ts';
import { closeMonth } from '../src/domain/stock-close.ts';
import { balanceOf } from '../src/domain/stock-close-check.ts';
import { countDifferences } from '../src/domain/stock-count.ts';
import { surplusAmount } from '../src/domain/stock-surplus.ts';
import { amountBelowDongError, belowOneDongBooked, enteredRateCheck } from '../src/record.ts';
import { buildVoucherPrintLinesFromJournal } from '../src/voucher-print.ts';

const UUID_1 = '0192f0c0-0000-7000-8000-000000000001';
const UUID_2 = '0192f0c0-0000-7000-8000-000000000002';
const UUID_3 = '0192f0c0-0000-7000-8000-000000000003';

function mockTenantCtx(row: { base_currency?: string; localization_pack?: string; country_code?: string } | undefined) {
  let seenOrgId: string | undefined;
  const builder = {
    select: () => builder,
    where: (col: string, _op: string, val: string) => {
      if (col === 'org_id') seenOrgId = val;
      return builder;
    },
    executeTakeFirst: async () => row,
  };
  const trx = {
    selectFrom: () => builder,
  };
  return {
    ctx: { trx: trx as never, orgId: UUID_1 },
    seenOrgId: () => seenOrgId,
  };
}

describe('book-currency helper (#11182)', () => {
  it('computes exact minorUnitStep and roundBookAmount across 0/2/3/4-decimal currencies', () => {
    expect(minorUnitStep('VND')).toBe('1');
    expect(minorUnitStep('JPY')).toBe('1');
    expect(minorUnitStep('KRW')).toBe('1');
    expect(minorUnitStep('USD')).toBe('0.01');
    expect(minorUnitStep('EUR')).toBe('0.01');
    expect(minorUnitStep('GBP')).toBe('0.01');
    expect(minorUnitStep('SGD')).toBe('0.01');
    expect(minorUnitStep('KWD')).toBe('0.001');
    expect(minorUnitStep('BHD')).toBe('0.001');
    expect(minorUnitStep('CLF')).toBe('0.0001');
    expect(() => minorUnitStep('ZZZ')).toThrow(/UNKNOWN_CURRENCY/);

    expect(roundBookAmount('10.5', 'VND')).toBe('11');
    expect(roundBookAmount('10.5', 'JPY')).toBe('11');
    expect(roundBookAmount('10.235', 'USD')).toBe('10.24');
    expect(roundBookAmount('10.234', 'EUR')).toBe('10.23');
    expect(roundBookAmount('10.2345', 'KWD')).toBe('10.235');
    expect(roundBookAmount('-0.0001', 'USD')).toBe('0');
  });

  it('reads orgBookCurrency and orgLocale scoped strictly by org_id = ctx.orgId', async () => {
    const usdMock = mockTenantCtx({ base_currency: ' usd ', localization_pack: 'GLOBAL', country_code: 'us' });
    expect(await orgBookCurrency(usdMock.ctx)).toBe('USD');
    expect(usdMock.seenOrgId()).toBe(UUID_1);
    expect(await orgLocale(usdMock.ctx)).toEqual({
      baseCurrency: 'USD',
      localizationPack: 'global',
      countryCode: 'US',
    });

    const fallbackMock = mockTenantCtx(undefined);
    expect(await orgBookCurrency(fallbackMock.ctx)).toBe('VND');
    expect(await orgLocale(fallbackMock.ctx)).toEqual({
      baseCurrency: 'VND',
      localizationPack: 'vn',
      countryCode: 'VN',
    });
  });

  it('enforces per-currency AMOUNT_SCALE in assertBookAmount without silent rounding', () => {
    expect(assertBookAmount('1500000', 'VND')).toBe('1500000');
    expect(assertBookAmount('1500000.00', 'VND')).toBe('1500000');
    expect(assertBookAmount('125.50', 'USD')).toBe('125.5');
    expect(assertBookAmount('99.123', 'KWD')).toBe('99.123');
    expect(assertBookAmount('1000', 'JPY')).toBe('1000');

    for (const [val, ccy] of [
      ['100.5', 'VND'],
      ['100.5', 'JPY'],
      ['10.125', 'USD'],
      ['10.1234', 'KWD'],
    ] as const) {
      try {
        assertBookAmount(val, ccy, { lineNo: 1, account: '6422' });
        expect.fail(`expected AMOUNT_SCALE for ${val} ${ccy}`);
      } catch (err) {
        expect(err).toBeInstanceOf(DomainError);
        expect((err as DomainError).code).toBe('AMOUNT_SCALE');
        expect((err as DomainError).status).toBe(422);
      }
    }
  });
});

describe('broadened contract Zod schemas (#11182)', () => {
  it('accepts decimal book amounts on zVoucherAmount and zJournalAmount up to 4 decimals', () => {
    for (const ok of ['1', '12.50', '0.01', '0.001', '0.0001', '999999999999999.9999']) {
      expect(zVoucherAmount.safeParse(ok).success, ok).toBe(true);
      expect(zJournalAmount.safeParse(ok).success, ok).toBe(true);
    }
    expect(zJournalAmount.safeParse('0').success).toBe(true);
    expect(zJournalAmount.safeParse('0.00').success).toBe(true);
    expect(zVoucherAmount.safeParse('0').success).toBe(false);
    expect(zVoucherAmount.safeParse('0.0000').success).toBe(false);
    expect(zVoucherAmount.safeParse('1.12345').success).toBe(false);
    expect(zJournalAmount.safeParse('1.12345').success).toBe(false);
  });

  it('allows any supported zBaseCurrency on advance, inbox preview, recurring sales, and fx revaluation schemas', () => {
    const advancePayload = {
      advanceId: UUID_1,
      legalEntityId: UUID_2,
      partyId: UUID_3,
      partyName: 'Alice',
      date: '2026-11-01',
      dueDate: null,
      amount: '500.25',
      total: '500.25',
      currency: 'USD',
      payoutAccount: '1121',
      purpose: 'Travel',
    };
    expect(zAdvanceRequestProposalPayload.safeParse(advancePayload).success).toBe(true);
    expect(zInboxAdvanceRequestPreview.safeParse(advancePayload).success).toBe(true);
    expect(
      zEmployeeAdvanceView.safeParse({
        id: UUID_1,
        legalEntityId: UUID_2,
        partyId: UUID_3,
        partyName: 'Alice',
        advanceDate: '2026-11-01',
        dueDate: null,
        amount: '500.25',
        settledAmount: '0',
        remainingAmount: '500.25',
        currency: 'EUR',
        payoutAccount: '1121',
        purpose: 'Travel',
        status: 'draft',
        proposalId: null,
        payoutVoucherId: null,
        payoutJournalEntryId: null,
        isOverdue: false,
        lyFlags: [],
        createdBy: null,
        createdAt: '2026-11-01T00:00:00Z',
        updatedAt: '2026-11-01T00:00:00Z',
      }).success,
    ).toBe(true);

    // zFxRevaluationInput now accepts VND as a foreign currency (for non-VND book orgs; handlers enforce != orgBookCurrency).
    expect(
      zFxRevaluationInput.safeParse({
        asOf: '2026-12-31',
        rates: [{ currency: 'VND', rate: '0.00004' }],
        items: [{ account: '1122', currency: 'VND', foreignBalance: '25000000', bookVnd: '1000.50' }],
      }).success,
    ).toBe(true);

    const recurringBase = {
      name: 'Monthly Retainer',
      cadence: 'monthly' as const,
      dayOfMonth: 1,
      startDate: '2026-11-01',
      currency: 'USD',
      buyer: { kind: 'business' as const, name: 'Acme Ltd' },
      lines: [{ description: 'SaaS plan', quantity: '1', unitPrice: '99.95', vatRate: '0%' }],
    };
    expect(zRecurringSalesInvoiceCreateInput.safeParse(recurringBase).success).toBe(true);
    expect(zRecurringSalesInvoiceUpdateInput.safeParse({ id: UUID_1, ...recurringBase }).success).toBe(true);

    // Every contract-supported base currency is covered by finance's CURRENCY_MINOR_UNITS map.
    for (const [code, units] of Object.entries(CONTRACT_CURRENCY_MINOR_UNITS)) {
      expect(CURRENCY_MINOR_UNITS[code], code).toBe(units);
    }

    // Opening balance preview totals & opening invoice replace accept fractional book amounts up to 4 decimals.
    expect(
      zOpeningBalancePreview.safeParse({
        asOf: '2026-01-01',
        rows: [],
        totals: { debit: '1250.75', credit: '1250.75', difference: '0' },
        errors: [],
        openingEntry: null,
        firstEntryDate: null,
        lines: 2,
        invoices: 0,
        ok: true,
      }).success,
    ).toBe(true);
    expect(
      zOpeningInvoiceReplace.safeParse({
        partyId: UUID_1,
        accountCode: '131',
        invoices: [{ invoiceNumber: 'INV-1', issueDate: '2025-12-20', dueDate: '2026-01-20', amount: '125.50' }],
      }).success,
    ).toBe(true);

    // Financial statements contract preserves currency over oRPC.
    const parsedStatements = zFinancialStatements.safeParse({
      currency: 'USD',
      period: { period: '2026-Q1', kind: 'quarter', from: '2026-01-01', to: '2026-03-31' },
      b01: { asOf: '2026-03-31', lines: [], unmapped: [], balanced: true },
      b02: { from: '2026-01-01', to: '2026-03-31', lines: [], unmapped: [] },
      comparison: { startOfYear: null, lastYear: null, previous: null },
    });
    expect(parsedStatements.success).toBe(true);
    if (parsedStatements.success) expect(parsedStatements.data.currency).toBe('USD');
  });
});

describe('invoice minor-unit rounding and checkInvoice (#11182)', () => {
  const sampleInvoice = (over: Partial<ParsedInvoice> = {}): ParsedInvoice => ({
    source: 'einvoice_xml',
    invoiceType: '1',
    template: '1',
    series: 'C26TAA',
    number: '0000001',
    issueDate: '2026-11-01',
    currency: 'USD',
    exchangeRate: null,
    paymentMethod: 'TM/CK',
    seller: { name: 'Vendor Co', taxCode: null, address: null, email: null, phone: null },
    buyer: { name: 'Buyer Co', taxCode: null, address: null, email: null, phone: null },
    lines: [
      { lineNo: 1, nature: 'goods', code: null, description: 'A', unit: 'pcs', quantity: '1', unitPrice: '33.334', amount: '33.334', vatRate: '10%' },
      { lineNo: 2, nature: 'goods', code: null, description: 'B', unit: 'pcs', quantity: '1', unitPrice: '33.334', amount: '33.334', vatRate: '10%' },
      { lineNo: 3, nature: 'goods', code: null, description: 'C', unit: 'pcs', quantity: '1', unitPrice: '33.332', amount: '33.332', vatRate: '10%' },
    ],
    taxBreakdown: [{ rate: '10%', taxableAmount: '100.00', vatAmount: '10.00' }],
    subtotal: '100.00',
    vatTotal: '10.00',
    total: '110.00',
    totalInWords: null,
    taxAuthorityCode: null,
    hasSignature: false,
    ...over,
  });

  it('rounds sub-cent USD lines to 2 decimals with residual allocation, while leaving clean 2-decimal USD untouched', () => {
    const clean = sampleInvoice({
      lines: [{ lineNo: 1, nature: 'goods', code: null, description: 'A', unit: 'pcs', quantity: '1', unitPrice: '100.25', amount: '100.25', vatRate: '0%' }],
      taxBreakdown: [],
      subtotal: '100.25',
      vatTotal: '0',
      total: '100.25',
    });
    expect(roundInvoiceToBookCurrency(clean, 'USD').applied).toBeNull();
    expect(roundInvoiceToBookCurrency(clean, 'USD').refused).toBeNull();

    const rounded = roundInvoiceToBookCurrency(sampleInvoice(), 'USD');
    expect(rounded.refused).toBeNull();
    expect(rounded.applied).toEqual({ firstFraction: '33.334', difference: '0.01', lineNo: 1 });
    expect(rounded.invoice.lines.map((l) => l.amount)).toEqual(['33.34', '33.33', '33.33']);
    expect(sum(rounded.invoice.lines.map((l) => l.amount)).toFixed()).toBe('100');

    const checks = checkInvoice(sampleInvoice(), '2026-11-01', 'USD');
    expect(checks.find((c) => c.id === 'currency')).toBeUndefined();
    expect(checks.find((c) => c.id === 'amount_scale')).toMatchObject({ status: 'warn', code: 'amount_scale.rounded' });
  });

  it('still refuses fractional VND and checks belowOneDongBooked per currency', () => {
    const vndSubDong = sampleInvoice({
      currency: 'VND',
      lines: [{ lineNo: 1, nature: 'goods', code: null, description: 'A', unit: null, quantity: null, unitPrice: null, amount: '100', vatRate: '10%' }],
      taxBreakdown: [{ rate: '10%', taxableAmount: '100', vatAmount: '10.5' }],
      subtotal: '100',
      vatTotal: '10.5',
      total: '110.5',
    });
    const checks = checkInvoice(vndSubDong, '2026-11-01', 'VND');
    expect(checks.find((c) => c.id === 'amount_scale')).toMatchObject({ status: 'fail', code: 'amount_scale.fraction' });

    const payload = {
      invoice: { subtotal: '100.25', vatTotal: '10.05', total: '110.30' },
      lines: [{ amount: '100.25' }],
    } as Parameters<typeof belowOneDongBooked>[0];
    expect(belowOneDongBooked(payload, 'VND')).toBe('100.25');
    expect(belowOneDongBooked(payload, 'JPY')).toBe('100.25');
    expect(belowOneDongBooked(payload, 'USD')).toBeNull();
    expect(belowOneDongBooked(payload, 'KWD')).toBeNull();
    expect(amountBelowDongError('10.125', 'USD').message).toContain('USD');
    expect(enteredRateCheck('EUR', '1.085', 'USD').message).toContain('USD');
  });
});

describe('core FX conversion, settlement, rate hub, and revaluation across currencies (#11182)', () => {
  it('converts EUR invoices into USD (2 decimals) and KWD (3 decimals) with exact residual fit', () => {
    expect(toBookAmount('100', money('1.08555'), 'USD').toFixed()).toBe('108.56');
    expect(toBookAmount('100', money('0.33334'), 'KWD').toFixed()).toBe('33.334');
    expect(toBookAmount('100', money('154.555'), 'JPY').toFixed()).toBe('15456');
    expect(toDong('100.5', money('25450.5')).toFixed()).toBe('2557775');

    interface TestLine {
      amount: string;
      unitPrice: string | null;
    }
    interface TestInvoice {
      currency: string;
      subtotal: string;
      vatTotal: string;
      total: string;
      lines: TestLine[];
    }
    const { invoice, foreign } = convertInvoice<TestLine, TestInvoice>(
      {
        currency: 'EUR',
        subtotal: '100',
        vatTotal: '20',
        total: '120',
        lines: [
          { amount: '33.33', unitPrice: '33.33' },
          { amount: '33.33', unitPrice: '33.33' },
          { amount: '33.34', unitPrice: '33.34' },
        ],
      },
      '1.085',
      (l) => l.amount,
      (l, amount) => ({ ...l, amount }),
      'USD',
    );
    expect(invoice.subtotal).toBe('108.5');
    expect(invoice.vatTotal).toBe('21.7');
    expect(invoice.total).toBe('130.2');
    expect(sum(invoice.lines.map((l) => l.amount)).equals(money(invoice.subtotal))).toBe(true);
    expect(foreign.currency).toBe('EUR');
  });

  it('computes FX settlement reserving minorUnitStep(bookCurrency) for USD (0.01), KWD (0.001), JPY (1), and VND (1)', () => {
    // EUR vendor invoice in USD books: EUR 100 booked at 1.10 = 110 USD, paid at 1.12 = 112 USD -> 2 USD FX loss.
    const usdLoss = computeFxSettlement({
      voucherType: 'bank_debit',
      invoice: {
        documentId: UUID_1,
        series: 'INV',
        number: '001',
        currency: 'EUR',
        bookRate: '1.10',
        foreignTotal: '100',
        bookTotal: '110',
        settledForeign: '0',
        settledBookVnd: '0',
      },
      foreignAmount: '100',
      settlementRate: '1.12',
      bookCurrency: 'USD',
    });
    expect(usdLoss).toMatchObject({
      bookVnd: '110',
      paidVnd: '112',
      fxDiffAccount: FX_LOSS_ACCOUNT,
      fxDiffVnd: '2',
    });

    // Partial installment in USD books reserves 0.01 USD (not 1 USD!): remainingBook = 0.05 -> maxPartialBook = 0.04.
    const usdReserve = computeFxSettlement({
      voucherType: 'bank_credit',
      invoice: {
        documentId: UUID_1,
        series: 'INV',
        number: '002',
        currency: 'EUR',
        bookRate: '1.10',
        foreignTotal: '10',
        bookTotal: '10',
        settledForeign: '8',
        settledBookVnd: '9.95',
      },
      foreignAmount: '1',
      settlementRate: '1.10',
      bookCurrency: 'USD',
    });
    expect(usdReserve).toMatchObject({ bookVnd: '0.04', paidVnd: '1.1', fxDiffAccount: FX_GAIN_ACCOUNT, fxDiffVnd: '1.06' });

    // Remaining 0.01 USD on partial installment throws OVER_SETTLED because it cannot reserve 0.01 for final installment.
    expect(() =>
      computeFxSettlement({
        voucherType: 'bank_credit',
        invoice: {
          documentId: UUID_1,
          series: 'INV',
          number: '002',
          currency: 'EUR',
          bookRate: '1.10',
          foreignTotal: '10',
          bookTotal: '10',
          settledForeign: '8',
          settledBookVnd: '9.99',
        },
        foreignAmount: '1',
        settlementRate: '1.10',
        bookCurrency: 'USD',
      }),
    ).toThrowError(FxSettlementError);

    // KWD book currency reserves 0.001 KWD on partial installment.
    const kwdReserve = computeFxSettlement({
      voucherType: 'bank_debit',
      invoice: {
        documentId: UUID_1,
        series: 'INV',
        number: '003',
        currency: 'USD',
        bookRate: '0.307',
        foreignTotal: '10',
        bookTotal: '3.07',
        settledForeign: '8',
        settledBookVnd: '3.065',
      },
      foreignAmount: '1',
      settlementRate: '0.307',
      bookCurrency: 'KWD',
    });
    expect(kwdReserve.bookVnd).toBe('0.004');

    // Invoice in the org's own book currency is rejected with NOT_FOREIGN_CURRENCY.
    expect(() =>
      computeFxSettlement({
        voucherType: 'bank_debit',
        invoice: {
          documentId: UUID_1,
          series: 'INV',
          number: '004',
          currency: 'USD',
          bookRate: '1',
          foreignTotal: '10',
          bookTotal: '10',
          settledForeign: '0',
          settledBookVnd: '0',
        },
        foreignAmount: '10',
        settlementRate: '1',
        bookCurrency: 'USD',
      }),
    ).toThrowError(FxSettlementError);
  });

  it('normalizes currency codes against dynamic bookCurrency and revalues in USD/EUR/JPY/KWD', () => {
    expect(normalizeCurrencyCode('VND', 'VND')).toBeNull();
    expect(normalizeCurrencyCode('VND', 'USD')).toBe('VND');
    expect(normalizeCurrencyCode('USD', 'USD')).toBeNull();

    // USD org revaluing EUR 100.50 receivable at 1.0855 -> 109.09275 -> 109.09 USD vs book 105.00 USD -> gain 4.09 USD.
    expect(revalue('asset', '100.50', '105.00', '1.0855', 'USD')).toEqual({
      rate: '1.0855',
      revaluedVnd: '109.09',
      difference: '4.09',
      outcome: 'gain',
    });
    expect(revalue('asset', '100', '30.500', '0.30755', 'KWD')).toEqual({
      rate: '0.30755',
      revaluedVnd: '30.755',
      difference: '0.255',
      outcome: 'gain',
    });
    expect(revalue('asset', '100.5', '15000', '154.5', 'JPY')).toEqual({
      rate: '154.5',
      revaluedVnd: '15527',
      difference: '527',
      outcome: 'gain',
    });

    const sheet = buildFxRevaluation({
      asOf: '2026-12-31',
      legalEntityId: UUID_1,
      regime: 'tt133',
      bankName: null,
      rates: new Map([['EUR', '1.0855']]),
      excluded: new Set(),
      invoices: [],
      typed: [{ account: '1122', currency: 'EUR', label: 'EUR Bank', foreignBalance: '100.50', bookVnd: '105.00', bookSource: 'typed' }],
      truncated: false,
      bookCurrency: 'USD',
    });
    expect(sheet.totals).toEqual({ gain: '4.09', loss: '0', net: '4.09' });
  });
});

describe('opening balances, B03 cash flow, and overview in non-VND currencies (#11182)', () => {
  const chart = new Map<string, OpeningChartAccount>([
    ['1111', { code: '1111', name: 'Cash', active: true }],
    ['4111', { code: '4111', name: 'Equity', active: true }],
  ]);

  it('accepts cents in USD/EUR opening balances, 3 decimals in KWD, and rejects excess decimals in JPY/VND', () => {
    expect(parseOpeningAmount('1250.75', 'USD')).toEqual({ ok: true, value: '1250.75' });
    expect(parseOpeningAmount('1250.755', 'USD')).toEqual({ ok: false, error: 'AMOUNT_FRACTION' });
    expect(parseOpeningAmount('10.125', 'KWD')).toEqual({ ok: true, value: '10.125' });
    expect(parseOpeningAmount('10.1255', 'KWD')).toEqual({ ok: false, error: 'AMOUNT_FRACTION' });
    expect(parseOpeningAmount('100.5', 'JPY')).toEqual({ ok: false, error: 'AMOUNT_FRACTION' });
    expect(parseOpeningAmount('100.5', 'VND')).toEqual({ ok: false, error: 'AMOUNT_FRACTION' });

    const checked = checkOpeningBalance(
      {
        asOf: '2026-01-01',
        rows: [
          { rowNo: 2, accountCode: '1111', accountName: 'Cash', debit: '1250.75', credit: '' },
          { rowNo: 3, accountCode: '4111', accountName: 'Equity', debit: '', credit: '1250.75' },
        ],
      },
      chart,
      { openingEntry: null, firstEntryDate: null },
      'USD',
    );
    expect(checked.preview.ok).toBe(true);
    expect(checked.preview.totals).toEqual({ debit: '1250.75', credit: '1250.75', difference: '0' });
  });

  it('preserves cents in B03 direct proportional allocations and overview for USD', () => {
    // Mixed cash inflow of $10.00 split across 3 equal credit weights (511: $10, 711: $10, 515: $10) where cash inflow is $10.00
    // (rest goes to non-cash debit 131: $20.00) -> proportional split in USD gives $3.33, $3.33, $3.34 (exact sum = $10.00).
    const mixed: CashFlowEntry = {
      entryId: UUID_1,
      reversal: false,
      lines: [
        { accountCode: '1121', debit: '10.00', credit: '0' },
        { accountCode: '131', debit: '20.00', credit: '0' },
        { accountCode: '511', debit: '0', credit: '10.00' },
        { accountCode: '711', debit: '0', credit: '10.00' },
        { accountCode: '515', debit: '0', credit: '10.00' },
      ],
    };
    const usdB03 = buildB03Direct('100.50', [mixed], 'USD');
    expect(usdB03.closingCash).toBe('110.5');
    const c01 = usdB03.lines.find((l) => l.code === '01')?.amount;
    const c06 = usdB03.lines.find((l) => l.code === '06')?.amount;
    expect(money(c01 ?? '0').plus(money(c06 ?? '0')).toFixed()).toBe('10');
    expect(c01).toBe('6.67');
    expect(c06).toBe('3.33');

    const contribs = classifyB03EntryContributions(mixed, 'USD');
    expect(sum(contribs.map((c) => c.amount)).toFixed()).toBe('10');

    const periods = overviewPeriods('this_month', '2026-11-15');
    const ov = buildOverview({
      range: 'this_month',
      periods,
      legalEntityId: UUID_1,
      balancesNow: [
        { legalEntityId: UUID_1, entryDate: '2026-11-15', currency: 'USD', reversal: false, lines: [{ accountCode: '1121', partyId: null, debit: '250.75', credit: '0' }] },
      ],
      balancesBefore: [],
      resultsNow: [
        { legalEntityId: UUID_1, entryDate: '2026-11-10', currency: 'USD', reversal: false, lines: [{ accountCode: '511', partyId: null, debit: '0', credit: '500.50' }] },
      ],
      resultsBefore: [],
      monthly: [],
      empty: false,
      bookCurrency: 'USD',
    });
    expect(ov.cash.amount).toBe('250.75');
    expect(ov.profit.amount).toBe('500.5');
  });
});

describe('depreciation, provisions, budgets, variance, stock & print across currencies (#11182)', () => {
  it('computes straight-line depreciation and summary to 2 decimals for USD and whole units for VND/JPY', () => {
    const asset = { cost: '100', startMonth: '2026-01-01', months: 3, endedMonth: null };
    expect(monthAmount(asset, '2026-01-01', 'USD')).toBe('33.33');
    expect(monthAmount(asset, '2026-02-01', 'USD')).toBe('33.33');
    expect(monthAmount(asset, '2026-03-01', 'USD')).toBe('33.34');
    expect(monthAmount(asset, '2026-01-01', 'VND')).toBe('33');
    expect(monthAmount(asset, '2026-03-01', 'VND')).toBe('34');
    expect(monthAmount(asset, '2026-01-01', 'JPY')).toBe('33');

    const summary = summarizeFixedAssets(
      [{ kind: 'fixed_asset', cost: '100', posted: '0', remaining: '100', startMonth: '2026-01', months: 3 }],
      'all',
      undefined,
      'USD',
    );
    expect(summary.estimatedMonthlyCharge).toBe('33.33');
  });

  it('rounds bad-debt provisions, expense budgets, and expense variance to book-currency minor units', () => {
    const prov = buildBadDebtProvision(
      [
        {
          documentId: UUID_1,
          partyId: UUID_2,
          partyName: 'Cust',
          series: 'INV',
          number: '1',
          date: '2025-01-01',
          dueDate: '2025-01-31',
          amountDue: '100.33',
          daysOverdue: 200,
          monthsOverdue: 7,
          band: 'months_6_to_12',
        },
      ],
      [],
      '0',
      'USD',
    );
    // 100.33 * 30% = 30.099 -> 30.10 USD (canonical '30.1')
    expect(prov.required).toBe('30.1');

    const budgets = buildExpenseBudgets({
      month: '2026-04',
      today: '2026-04-10',
      books: [],
      booksStart: '2026-01-01',
      monthlyAmounts: [
        { month: '2026-01', rows: [{ accountCode: '6422', net: '10' }] },
        { month: '2026-02', rows: [{ accountCode: '6422', net: '10' }] },
        { month: '2026-03', rows: [{ accountCode: '6422', net: '10.01' }] },
        { month: '2026-04', rows: [{ accountCode: '6422', net: '5' }] },
      ],
      manualBudgets: new Map(),
      bookCurrency: 'USD',
    });
    const officeRow = budgets.categories.find((c) => c.category === 'office_other');
    // 30.01 / 3 = 10.0033... -> 10 USD; try 10.04 / 3 -> 3.35
    expect(officeRow?.defaultBudget).toBe('10');

    expect(averageOf([money('10'), money('10'), money('10.04')], 'USD').toFixed()).toBe('10.01');
    expect(averageOf([money('10'), money('10'), money('10.04')], 'VND').toFixed()).toBe('10');
    const variance = buildExpenseVariance(
      '2026-04',
      [
        { month: '2026-01', rows: [{ accountCode: '6422', net: '100' }] },
        { month: '2026-02', rows: [{ accountCode: '6422', net: '100' }] },
        { month: '2026-03', rows: [{ accountCode: '6422', net: '100.04' }] },
        { month: '2026-04', rows: [{ accountCode: '6422', net: '10000000' }] },
      ],
      [],
      '2026-01-01',
      'USD',
    );
    expect(variance.lines[0]?.average.basis).toBe('100.01');
  });

  it('preserves minor-unit scale in stock close check, count, surplus, closeMonth, and inventory health', () => {
    expect(balanceOf([{ debit: '12.34', credit: '2.10' }], 'USD')).toBe('10.24');
    expect(balanceOf([{ debit: '12.34', credit: '2.10' }], 'VND')).toBe('10');

    const countUsd = countDifferences(
      [
        {
          itemId: UUID_1,
          code: 'SKU-1',
          name: 'Widget',
          unit: 'pcs',
          stockAccount: '156',
          bookQuantity: '10',
          averageCost: '3.335',
          countedQuantity: '7',
          unitCost: null,
        },
      ],
      '10',
      'USD',
    );
    // Shortage of 3 * 3.335 = 10.005 -> 10.01 USD; within norm 1 * 3.335 = 3.335 -> 3.34 USD.
    expect(countUsd.lines[0]?.value).toBe('-10.01');
    expect(countUsd.lines[0]?.withinNorm).toBe('3.34');
    expect(countUsd.total).toBe('10.01');

    // Trace difference reserves 0.01 USD instead of 1 USD.
    const tinyUsd = countDifferences(
      [
        {
          itemId: UUID_1,
          code: 'SKU-2',
          name: 'Pin',
          unit: 'pcs',
          stockAccount: '156',
          bookQuantity: '1',
          averageCost: '0.001',
          countedQuantity: '2',
          unitCost: null,
        },
      ],
      '0',
      'USD',
    );
    expect(tinyUsd.lines[0]?.value).toBe('0.01');

    expect(surplusAmount([{ amount: '12.34' }, { amount: '0.16' }], 'USD')).toBe('12.5');
    expect(surplusAmount([{ amount: '12.34' }, { amount: '0.16' }], 'VND')).toBe('13');

    const closedUsd = closeMonth(
      [
        {
          itemId: UUID_1,
          code: 'SKU-1',
          name: 'Widget',
          unit: 'pcs',
          stockAccount: '156',
          moves: [
            { id: UUID_1, date: '2026-11-01', quantity: '3', value: '10', sourceType: 'document_line' },
            { id: UUID_2, date: '2026-11-15', quantity: '-1', value: null, sourceType: 'document_line' },
          ],
        },
      ],
      '2026-11',
      'monthly_weighted_average',
      'USD',
    );
    expect(closedUsd.total).toBe('3.33');

    // Inventory health uses minorUnitStep('USD') = 0.01 tolerance (0.05 gap flags mismatch in USD, 0.50 gap does not flag in VND).
    const healthBase = {
      period: '2026-11',
      from: '2026-11-01',
      to: '2026-11-30',
      flowTo: '2026-11-30',
      asOf: '2026-11-30',
      periodDays: 30,
      legalEntityId: UUID_1,
      regime: 'tt133' as const,
      costingMethod: 'monthly_weighted_average' as const,
      gl152: '0',
      gl153: '0',
      gl155: '0',
      gl156: '100.50',
      existingProvision2294: '0',
      waitingShortage1381: '0',
      periodCogs: '50',
      skus: [
        {
          itemId: UUID_1,
          code: 'SKU-1',
          name: 'Widget',
          unit: 'pcs',
          stockAccount: '156',
          active: true,
          closingQuantity: '10',
          closingValue: '100.00',
          outQuantity: '5',
          unitCost: '10',
          unpricedMove: false,
          lastOutDate: '2026-11-20',
          lastInDate: '2026-11-01',
          lastReceiptUnitCost: '10',
        },
      ],
      lastClosedMonth: '2026-10',
      unclosedMonths: [],
      unpostedProvisionalCogsVnd: '12.345',
      lockedThrough: null,
      pendingProposalId: null,
      itemsScanned: 1,
      itemsTruncated: false,
    };
    const usdHealth = buildInventoryHealthWorkbench({ ...healthBase, bookCurrency: 'USD' });
    expect(usdHealth.gl.glSubledgerMismatch).toBe(true);
    expect(usdHealth.cogsHealth.unpostedProvisionalCogsVnd).toBe('12.35');

    const vndHealth = buildInventoryHealthWorkbench({ ...healthBase, bookCurrency: 'VND' });
    expect(vndHealth.gl.glSubledgerMismatch).toBe(false);
    expect(vndHealth.cogsHealth.unpostedProvisionalCogsVnd).toBe('12');
  });

  it('formats voucher titles cleanly with unambiguous separators and passes non-VND currency through voucher print lines', () => {
    expect(voucherTitle({ type: 'cash_payment', total: '1500000', description: 'Tra tien', party: null }, 'VND')).toBe('Phiếu chi 1.500.000 đ: Tra tien');
    expect(voucherTitle({ type: 'bank_debit', total: '1234.56', description: 'SaaS bill', party: null }, 'USD')).toBe('Giấy báo Nợ 1,234.56 USD: SaaS bill');
    expect(voucherTitle({ type: 'bank_debit', total: '1234', description: 'Whole KWD', party: null }, 'KWD')).toBe('Giấy báo Nợ 1,234 KWD: Whole KWD');
    expect(voucherTitle({ type: 'bank_debit', total: '1.234', description: 'Fils KWD', party: null }, 'KWD')).toBe('Giấy báo Nợ 1.234 KWD: Fils KWD');
    expect(journalVoucherTitle({ total: '1234.56', description: 'Accrual' }, 'USD')).toBe('Phiếu kế toán 1,234.56 USD: Accrual');

    const printLines = buildVoucherPrintLinesFromJournal(
      [
        { account_code: '6422', debit: '123.45', credit: '0', memo: 'Cloud hosting' },
        { account_code: '1121', debit: '0', credit: '123.45', memo: 'Cloud hosting' },
      ],
      'USD',
    );
    expect(printLines).toEqual([
      { debitAccount: '6422', creditAccount: '1121', amount: '123.45', currency: 'USD', memo: 'Cloud hosting' },
    ]);
  });
});
