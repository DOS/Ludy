// SPDX-License-Identifier: AGPL-3.0-only
// Multi-currency Slice 2 unit tests (#11183, Refs #11177): verifies 2-decimal USD/EUR (and 0-decimal JPY/VND)
// across bank multi-match & fee settlement, voucher titles, employee advances/claims (VN vs global 5M gate),
// recurring sales, payment reminders (VietQR VND-only), risk control, anomaly checks, searchAmount,
// closing/periodic depreciation with cents, and checkInvoice <TGia> gating while keeping Vietnam VND 100% unchanged.
import { describe, expect, it } from 'vitest';
import {
  zRecurringSalesInvoiceCreateInput,
  zRecurringSalesInvoiceUpdateInput,
} from '@ludy/kernel-contract';
import { DomainError } from '@ludy/kernel-runtime';
import { checkInvoice, type ParsedInvoice } from '@ludy/l10n-vn';
import { assertBookAmount } from '../src/book-currency.ts';
import {
  amountCheck,
  anomalyChecks,
  payrollCashCheck,
  priceCheck,
  supplierCashCheck,
} from '../src/domain/anomaly.ts';
import {
  buildBankFeeSettlementPlan,
  computeBankFeeDelta,
  defaultBankFeeTolerance,
  defaultBankFeeToleranceMin,
} from '../src/domain/bank-fee-settlement.ts';
import {
  fitOf,
  layOpenInvoices,
  suggestOneToMany,
  unallocatedOf,
  voucherLinesFor,
} from '../src/domain/bank-multi-match.ts';
import { voucherTitle } from '../src/domain/cash-voucher.ts';
import { evaluateExpenseClaimLines } from '../src/domain/employee-advance.ts';
import { journalVoucherTitle } from '../src/domain/journal-voucher.ts';
import { depreciationOpen } from '../src/domain/month-close.ts';
import {
  allocateReceivable,
  reminderLang,
  totalOf,
} from '../src/domain/payment-reminder.ts';
import { buildPeriodicChecklist } from '../src/domain/periodic-ops.ts';
import { computeRecurringSalesLines } from '../src/domain/recurring-sales.ts';
import {
  evaluateRiskControlSummary,
  findDuplicateSupplierInvoices,
  findHighValueMissingTaxCode,
  resolveRiskControlDocVnd,
} from '../src/domain/risk-control.ts';
import { openAssetMonths } from '../src/domain/year-end.ts';
import { reminderQr } from '../src/payment-reminders.ts';
import { searchAmount } from '../src/search.ts';

const UUID_1 = '0192f0c0-0000-7000-8000-000000000001';
const UUID_2 = '0192f0c0-0000-7000-8000-000000000002';
const UUID_3 = '0192f0c0-0000-7000-8000-000000000003';

describe('bank multi-match & AMOUNT_SCALE (#11183)', () => {
  it('lays and suggests 2-decimal USD/EUR allocations without integer truncation', () => {
    const laid = layOpenInvoices('325.75', [
      { id: UUID_1, series: 'INV', number: '001', date: '2026-10-01', total: '125.50' },
      { id: UUID_2, series: 'INV', number: '002', date: '2026-10-05', total: '200.25' },
    ]);
    expect(laid.remainingBalance).toBe('0');
    expect(laid.invoices.map((i) => ({ id: i.id, open: i.open }))).toEqual([
      { id: UUID_1, open: '125.5' },
      { id: UUID_2, open: '200.25' },
    ]);

    const exact = suggestOneToMany({ id: UUID_3, amount: '325.75' }, laid.invoices, 'USD');
    expect(exact.fit).toBe('exact');
    expect(exact.allocations).toEqual([
      { bankLineId: UUID_3, invoiceId: UUID_1, amount: '125.5' },
      { bankLineId: UUID_3, invoiceId: UUID_2, amount: '200.25' },
    ]);

    // Greedy partial split preserves 2-decimal cents instead of truncating to whole units.
    const partial = suggestOneToMany({ id: UUID_3, amount: '150.75' }, laid.invoices, 'EUR');
    expect(partial.fit).toBe('partial');
    expect(partial.allocations).toEqual([
      { bankLineId: UUID_3, invoiceId: UUID_1, amount: '125.5' },
      { bankLineId: UUID_3, invoiceId: UUID_2, amount: '25.25' },
    ]);

    // Unallocated remainder and voucher lines preserve cents cleanly.
    const overLine = { id: UUID_3, amount: '400.50' };
    const allocs = [
      { bankLineId: UUID_3, invoiceId: UUID_1, amount: '125.50' },
      { bankLineId: UUID_3, invoiceId: UUID_2, amount: '200.25' },
    ];
    expect(unallocatedOf([overLine], allocs)).toEqual([{ bankLineId: UUID_3, amount: '74.75' }]);
    expect(fitOf([overLine], laid.invoices, allocs)).toBe('partial');
    expect(voucherLinesFor(overLine, true, laid.invoices, allocs).map((l) => l.amount)).toEqual([
      '125.5',
      '200.25',
      '74.75',
    ]);
  });

  it('rejects fractional VND allocations with AMOUNT_SCALE while allowing 2-decimal USD', () => {
    expect(assertBookAmount('125.50', 'USD')).toBe('125.5');
    expect(assertBookAmount('1500000', 'VND')).toBe('1500000');

    for (const [amount, currency] of [
      ['100.5', 'VND'],
      ['100.01', 'VND'],
      ['10.125', 'USD'],
    ] as const) {
      let caught: unknown = null;
      try {
        assertBookAmount(amount, currency);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DomainError);
      expect((caught as DomainError).code).toBe('AMOUNT_SCALE');
      expect((caught as DomainError).status).toBe(422);
    }
  });
});

describe('bank fee settlement (#11183)', () => {
  it('computes per-currency fee tolerances and builds balanced 2-decimal USD/EUR settlement plans', () => {
    expect(defaultBankFeeToleranceMin('VND')).toBe('50000');
    expect(defaultBankFeeToleranceMin('USD')).toBe('2');
    expect(defaultBankFeeToleranceMin('EUR')).toBe('2');
    expect(defaultBankFeeToleranceMin('JPY')).toBe('300');
    expect(defaultBankFeeToleranceMin('KRW')).toBe('3000');

    expect(defaultBankFeeTolerance('1000.50', 'USD')).toBe('20.01');
    expect(defaultBankFeeTolerance('50.00', 'USD')).toBe('2');
    expect(defaultBankFeeTolerance('1000000', 'VND')).toBe('50000');

    const delta = computeBankFeeDelta('sale', '985.25', '1000.50', 'USD');
    expect(delta).not.toBeNull();
    expect(delta?.delta.toFixed()).toBe('15.25');
    expect(computeBankFeeDelta('sale', '985.125', '1000.50', 'USD')).toBeNull();
    expect(computeBankFeeDelta('sale', '985000.5', '1000000', 'VND')).toBeNull();

    const plan = buildBankFeeSettlementPlan({
      direction: 'sale',
      currency: 'USD',
      bookCurrency: 'USD',
      bankLineDate: '2026-10-15',
      lockedThrough: null,
      bankLineAmount: '985.25',
      invoiceOpenAmount: '1000.50',
      cashAccount: '1121',
      invoiceSeries: 'INV',
      invoiceNumber: '0042',
    });
    expect(plan.ok).toBe(true);
    if (plan.ok) {
      expect(plan.plan.feeAmount).toBe('15.25');
      expect(plan.plan.bankAmount).toBe('985.25');
      expect(plan.plan.invoiceOpenAmount).toBe('1000.5');
      expect(plan.plan.description).toContain('15.25 USD');
    }

    // VND behavior stays 100% unchanged.
    const vndPlan = buildBankFeeSettlementPlan({
      direction: 'sale',
      currency: 'VND',
      bankLineDate: '2026-10-15',
      lockedThrough: null,
      bankLineAmount: '985000',
      invoiceOpenAmount: '1000000',
      cashAccount: '1121',
      invoiceSeries: 'C26TAA',
      invoiceNumber: '0001',
    });
    expect(vndPlan.ok).toBe(true);
    if (vndPlan.ok) {
      expect(vndPlan.plan.feeAmount).toBe('15000');
      expect(vndPlan.plan.description).toContain('15000 đ');
    }
  });
});

describe('voucher titles for supplier settlement, payroll payment & year closing (#11183)', () => {
  it('formats non-VND currency units with cents while leaving VND formatting unchanged', () => {
    expect(
      voucherTitle(
        { type: 'bank_debit', total: '1250.75', description: 'Pay Supplier', party: { name: 'Acme' } },
        'USD',
      ),
    ).toContain('1,250.75 USD');
    expect(
      voucherTitle(
        { type: 'bank_debit', total: '1250000', description: 'Thanh toán NCC', party: { name: 'Acme' } },
        'VND',
      ),
    ).toContain('1.250.000 đ');
    expect(
      journalVoucherTitle({ total: '8420.5', description: 'Year-end closing 2026' }, 'EUR'),
    ).toContain('8,420.5 EUR');
    expect(
      journalVoucherTitle({ total: '8420000', description: 'Kết chuyển 2026' }, 'VND'),
    ).toContain('8.420.000 đ');
  });
});

describe('employee advances & expense claims VN vs global 5M gate (#11183)', () => {
  const sampleCashLine = {
    lineNo: 1,
    expenseDate: '2026-06-15',
    description: 'Client dinner',
    expenseAccount: '6428',
    amountNet: '5500000',
    vatAmount: '550000',
    vatDeductible: true,
    paymentMethod: 'cash' as const,
    vendorName: 'Restaurant',
    vendorTaxCode: '0101234567',
    invoiceSeries: '1C26TAA',
    invoiceNumber: '0000123',
    invoiceDate: '2026-06-15',
    purchaseDocumentId: null,
    receiptFileId: null,
  };

  it('keeps VN 5M VND non-cash VAT blocker active for vn pack and disables it for global pack', () => {
    const vnEval = evaluateExpenseClaimLines([sampleCashLine], { localizationPack: 'vn' });
    expect(vnEval.hasVatNonCashRisk).toBe(true);
    expect(vnEval.blockingNonCashVatLineNos).toEqual([1]);
    expect(vnEval.lyFlags.some((f) => f.code === 'non_cash_vat_risk_5m')).toBe(true);

    const globalEval = evaluateExpenseClaimLines([sampleCashLine], { localizationPack: 'global' });
    expect(globalEval.hasVatNonCashRisk).toBe(false);
    expect(globalEval.blockingNonCashVatLineNos).toEqual([]);
    expect(globalEval.lyFlags.some((f) => f.code === 'non_cash_vat_risk_5m')).toBe(false);
  });

  it('preserves 2-decimal USD expense claim totals', () => {
    const usdEval = evaluateExpenseClaimLines(
      [{ ...sampleCashLine, amountNet: '120.45', vatAmount: '12.05' }],
      { localizationPack: 'global' },
    );
    expect(usdEval.totalNet).toBe('120.45');
    expect(usdEval.totalVat).toBe('12.05');
    expect(usdEval.totalAmount).toBe('132.5');
  });
});

describe('recurring sales multi-currency (#11183)', () => {
  it('computes 2-decimal USD/EUR line amounts and VAT while keeping VND whole-dong rounding unchanged', () => {
    const usd = computeRecurringSalesLines(
      [{ description: 'Retainer', unit: 'mo', quantity: '3', unitPrice: '33.335', vatRate: '10%' }],
      ' usd ',
    );
    expect(usd.error).toBeNull();
    expect(usd.computed.subtotal).toBe('100.01');
    expect(usd.computed.vatAmount).toBe('10');
    expect(usd.computed.total).toBe('110.01');

    const vnd = computeRecurringSalesLines(
      [{ description: 'Dịch vụ', unit: 'tháng', quantity: '3', unitPrice: '33333.5', vatRate: '10%' }],
      'VND',
    );
    expect(vnd.error).toBeNull();
    expect(vnd.computed.subtotal).toBe('100001');
    expect(vnd.computed.vatAmount).toBe('10000');
    expect(vnd.computed.total).toBe('110001');
  });

  it('leaves currency undefined when omitted on create/update contract inputs so handlers default to orgBookCurrency', () => {
    const base = {
      name: 'Monthly Hosting',
      cadence: 'monthly' as const,
      dayOfMonth: 1,
      startDate: '2026-11-01',
      buyer: { kind: 'business' as const, name: 'Acme Corp' },
      lines: [{ description: 'Hosting', quantity: '1', unitPrice: '49.99', vatRate: '0%' }],
    };
    const created = zRecurringSalesInvoiceCreateInput.parse(base);
    expect(created.currency).toBeUndefined();
    const updated = zRecurringSalesInvoiceUpdateInput.parse({ id: UUID_1, ...base });
    expect(updated.currency).toBeUndefined();
  });
});

describe('payment reminders language & VietQR VND gate (#11183)', () => {
  it('uses English for global orgs, keeps VN language rules unchanged, and gates VietQR strictly on VND', () => {
    expect(reminderLang([{ currency: 'VND' }], 'vn')).toBe('vi');
    expect(reminderLang([{ currency: 'USD' }], 'vn')).toBe('en');
    expect(reminderLang([{ currency: 'USD' }], 'global')).toBe('en');
    expect(reminderLang([{ currency: 'VND' }], 'global')).toBe('en');

    const fakeLookup = () => ({ napasBin: '970436' });
    expect(reminderQr({ bankCode: 'VCB', number: '0123456789' }, '1000000', 'LN01', true, fakeLookup)).not.toBeNull();
    expect(reminderQr({ bankCode: 'VCB', number: '0123456789' }, '100.50', 'LN01', false, fakeLookup)).toBeNull();

    const rec = allocateReceivable(
      [
        { id: UUID_1, series: 'INV', number: '1', date: '2026-09-01', total: '250.75', currency: 'USD' },
        { id: UUID_2, series: 'INV', number: '2', date: '2026-09-10', total: '100.25', currency: 'USD' },
      ],
      '351',
      '2026-10-20',
      30,
    );
    expect(totalOf(rec.open)).toBe('351');
    expect(rec.open[0]?.amountDue).toBe('250.75');
    expect(rec.open[1]?.amountDue).toBe('100.25');
  });
});

describe('risk control & anomaly checks (#11183)', () => {
  it('converts FX invoices to book currency minor units via toBookAmount and gates VN 5M missing-MST rule on vn pack', () => {
    const eurDoc = {
      documentId: UUID_1,
      partyId: UUID_2,
      partyName: 'Euro Vendor',
      invoiceNumber: 'INV-100',
      invoiceDate: '2026-10-05',
      total: '100',
      currency: 'EUR',
      exchangeRate: '1.0855',
      taxCode: null,
    };
    const resolvedUsd = resolveRiskControlDocVnd(eurDoc, 'USD');
    expect(resolvedUsd.totalVnd).toBe('108.55');
    expect(resolvedUsd.missingExchangeRate).toBe(false);

    const dups = findDuplicateSupplierInvoices(
      [
        { ...eurDoc, documentId: UUID_1, currency: 'USD', total: '125.50', exchangeRate: null },
        { ...eurDoc, documentId: UUID_3, currency: 'USD', total: '125.50', exchangeRate: null },
      ],
      'USD',
    );
    expect(dups).toHaveLength(1);
    expect(dups[0]?.totalAmount).toBe('251');

    const highVndDoc = {
      documentId: UUID_1,
      partyId: UUID_2,
      partyName: 'No Tax Vendor',
      invoiceNumber: '00001',
      invoiceDate: '2026-10-05',
      total: '6000000',
      currency: 'VND',
      taxCode: null,
    };
    expect(findHighValueMissingTaxCode([highVndDoc], undefined, { bookCurrency: 'VND', localizationPack: 'vn' })).toHaveLength(1);
    expect(findHighValueMissingTaxCode([highVndDoc], undefined, { bookCurrency: 'USD', localizationPack: 'global' })).toHaveLength(0);

    const globalSummary = evaluateRiskControlSummary({
      legalEntityId: UUID_1,
      month: '2026-10',
      purchaseDocs: [
        { ...eurDoc, documentId: UUID_1, currency: 'USD', total: '125.50', exchangeRate: null },
        { ...eurDoc, documentId: UUID_3, currency: 'USD', total: '125.50', exchangeRate: null },
      ],
      pendingProposals: [],
      asOfIso: '2026-10-20T00:00:00.000Z',
      bookCurrency: 'USD',
      localizationPack: 'global',
    });
    expect(globalSummary.highValueMissingTaxCode).toHaveLength(0);
    expect(globalSummary.duplicateInvoices).toHaveLength(1);
  });

  it('formats non-VND anomaly checks with minor units and gates VN cash checks on vn pack', () => {
    const history = ['100.25', '100.25', '100.25', '100.25', '100.25'];
    const amtFlag = amountCheck('350.5', history, 'invoice', 'USD');
    expect(amtFlag?.params?.total).toBe('350.5');
    expect(amtFlag?.params?.usual).toBe('100.25');
    expect(amtFlag?.message).toContain('350.5 USD');

    const vndFlag = amountCheck('3500000', ['1000000', '1000000', '1000000', '1000000', '1000000'], 'invoice', 'VND');
    expect(vndFlag?.message).toContain('3500000 đ');

    const priceFlag = priceCheck(
      [{ description: 'Cloud server', unitPrice: '150.75' }],
      [{ description: 'Cloud server', unitPrice: '100.25', documentId: UUID_1 }],
      'USD',
    );
    expect(priceFlag?.params?.current).toBe('150.75');
    expect(priceFlag?.message).toContain('150.75 USD');

    const combined = anomalyChecks(
      {
        sellerBankAccount: null,
        total: '350.5',
        lines: [{ description: 'Cloud server', unitPrice: '150.75' }],
      },
      {
        totals: history,
        prices: [{ description: 'Cloud server', unitPrice: '100.25', documentId: UUID_1 }],
        bankAccounts: [],
      },
      'USD',
    );
    expect(combined.map((c) => c.id)).toEqual(['anomaly_amount', 'anomaly_price']);

    expect(payrollCashCheck(2, 'vn')).not.toBeNull();
    expect(payrollCashCheck(2, 'global')).toBeNull();

    const cashInput = {
      type: 'cash_payment' as const,
      date: '2026-10-05',
      amount: '6000000',
      isSupplier: true,
      lines: [{ account: '331' }],
    };
    expect(supplierCashCheck(cashInput, undefined, 'vn')).not.toBeNull();
    expect(supplierCashCheck(cashInput, undefined, 'global')).toBeNull();
  });
});

describe('searchAmount multi-currency (#11183)', () => {
  it('parses decimal amounts for USD/EUR while keeping VND 0-decimal parsing unchanged', () => {
    expect(searchAmount('1.234.567 đ', 'VND')).toBe('1234567');
    expect(searchAmount('1,5', 'VND')).toBeNull();
    expect(searchAmount('12.50', 'VND')).toBeNull();

    expect(searchAmount('$1,234.56', 'USD')).toBe('1234.56');
    expect(searchAmount('USD $100.50', 'USD')).toBe('100.5');
    expect(searchAmount('1234.50 USD', 'USD')).toBe('1234.5');
    expect(searchAmount('USD 99.99', 'USD')).toBe('99.99');
    expect(searchAmount('1.234,50 €', 'EUR')).toBe('1234.5');
    expect(searchAmount('12.3456', 'USD')).toBeNull();

    expect(searchAmount('¥12,500', 'JPY')).toBe('12500');
    expect(searchAmount('12.50', 'JPY')).toBeNull();
  });
});

describe('closing & periodic depreciation with cents (#11183 Slice 1 follow-ups)', () => {
  const usdMicroAsset = {
    id: UUID_1,
    kind: 'fixed_asset' as const,
    cost: '1',
    startMonth: '2026-01-01',
    months: 12,
    endedMonth: null,
  };

  it('recognizes sub-unit cent monthly depreciation for USD where VND integer floor would be 0', () => {
    // 1 / 12 = 0.08 USD per month (non-zero in USD, 0 in whole VND for months 0..10).
    expect(depreciationOpen([usdMicroAsset], new Set(), '2026-01-01', 'VND')).toBe(false);
    expect(depreciationOpen([usdMicroAsset], new Set(), '2026-01-01', 'USD')).toBe(true);
    expect(depreciationOpen([usdMicroAsset], new Set([`${UUID_1}|2026-01-01`]), '2026-01-01', 'USD')).toBe(false);

    expect(openAssetMonths([usdMicroAsset], new Set(), 2026, '2026-04-05', 12, 'USD')).toBe(3);
    expect(openAssetMonths([usdMicroAsset], new Set(), 2026, '2026-04-05', 12, 'VND')).toBe(0);

    const checklist = buildPeriodicChecklist({
      month: '2026-01',
      bookCurrency: 'USD',
      fixedAssets: [{ ...usdMicroAsset, cost: '100' }],
      postedAssetIds: new Set(),
      depreciationPosted: false,
      depreciationPendingProposalId: null,
      recurringRulesTotal: 0,
      recurringDueCount: 0,
      recurringGeneratedCount: 0,
      unmatchedBankLinesCount: 0,
    });
    const depStep = checklist.steps.find((s) => s.key === 'depreciation_fixed_assets');
    expect(depStep?.status).toBe('action_needed');
    expect(depStep?.estimatedAmount).toBe('8.33');
  });
});

describe('checkInvoice <TGia> gating for non-VND orgs (#11183 Slice 1 follow-up)', () => {
  const eurXmlInvoice: ParsedInvoice = {
    source: 'einvoice_xml',
    invoiceType: '1',
    template: '1',
    series: 'C26TAA',
    number: '0000009',
    issueDate: '2026-10-15',
    currency: 'EUR',
    exchangeRate: '27500',
    paymentMethod: 'TM/CK',
    seller: { name: 'EU Vendor', taxCode: null, address: null, email: null, phone: null },
    buyer: { name: 'Buyer Co', taxCode: null, address: null, email: null, phone: null },
    lines: [
      { lineNo: 1, nature: 'goods', code: null, description: 'Software', unit: 'pcs', quantity: '1', unitPrice: '100.00', amount: '100.00', vatRate: '0%' },
    ],
    taxBreakdown: [{ rate: '0%', taxableAmount: '100.00', vatAmount: '0' }],
    subtotal: '100.00',
    vatTotal: '0',
    total: '100.00',
    totalInWords: null,
    taxAuthorityCode: null,
    hasSignature: false,
  };

  it('uses XML <TGia> for VND orgs but does not emit spurious currency.converted for non-VND book currencies', () => {
    const vndChecks = checkInvoice(eurXmlInvoice, '2026-10-20', 'VND');
    const vndCurr = vndChecks.find((c) => c.id === 'currency');
    expect(vndCurr?.code).toBe('currency.converted');
    expect(vndCurr?.status).toBe('warn');

    const usdChecks = checkInvoice(eurXmlInvoice, '2026-10-20', 'USD');
    const usdCurr = usdChecks.find((c) => c.id === 'currency');
    expect(usdCurr?.code).toBe('currency.unsupported');
    expect(usdCurr?.status).toBe('fail');
  });
});
