// Invoice check codes (issue #677): every outcome checkInvoice and the extraction job can write carries a code of
// INVOICE_CHECK_CODES, named after its check id, and every listed code is one they can write. The SPA words exactly
// that list (apps/app/test/invoice-checks.test.ts).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { INVOICE_CHECK_CODES, zCheck } from '@ludy/kernel-contract';
import { checkInvoice, classificationCheck, enterpriseCheckDigit, SIGNATURE_REASONS, type InvoiceCheck, type ParsedInvoice } from '@ludy/l10n-vn';
import { buyerTaxCodeCheck, relatedCheck } from '../src/extract.ts';
import { enteredRateCheck } from '../src/record.ts';
import { anomalyChecks, payrollCashCheck, payrollLiabilityCheck, supplierCashCheck } from '../src/domain/anomaly.ts';
import { negativeCashCheck } from '../src/domain/cash-balance.ts';

const parsed = JSON.parse(readFileSync(new URL('../../../packages/l10n-vn/test/fixtures/einvoice-basic.parsed.json', import.meta.url), 'utf8')) as ParsedInvoice;
// A checksum-valid code for the "valid" outcome, computed here rather than written out, so no valid code sits in a
// test file (the MST fixture guard); the same synthetic prefix as the guard's own test.
const VALID_CODE = `990000001${enterpriseCheckDigit('990000001')}`;
const invoice = (change: (i: ParsedInvoice) => void = () => {}): ParsedInvoice => {
  const copy = structuredClone(parsed);
  change(copy);
  return copy;
};

// One invoice per outcome, so that every branch of checkInvoice runs at least once.
const VARIANTS: ParsedInvoice[] = [
  invoice(),
  // A foreign-currency e-invoice with its own rate (#918), booked at it.
  invoice((i) => {
    i.currency = 'USD';
    i.exchangeRate = '25450';
  }),
  invoice((i) => {
    i.currency = 'USD';
    i.exchangeRate = null;
    i.subtotal = '1';
    i.total = '1';
    i.taxBreakdown = i.taxBreakdown.map((t) => ({ ...t, vatAmount: '1' }));
    i.issueDate = '2999-01-01';
    i.taxAuthorityCode = null;
    i.hasSignature = false;
  }),
  // A non-coded e-invoice (series prefix K) legitimately carries no tax authority code.
  invoice((i) => {
    i.series = 'K26TSB';
    i.taxAuthorityCode = null;
  }),
  // A VND invoice with an amount below one dong (#1282) that cannot be rounded: its total is not its rounded subtotal plus VAT.
  invoice((i) => {
    i.total = `${i.total}.5`;
  }),
  // And ones that are rounded (#2235): with the rounded lines adding up already, and with a difference on the largest line.
  invoice((i) => {
    i.lines[0]!.amount = '1000000.4';
  }),
  invoice((i) => {
    i.lines[0]!.amount = '1000000.4';
    i.subtotal = '1800001';
    i.total = '1980001';
  }),
  invoice((i) => {
    i.seller.taxCode = 'not a code';
    i.issueDate = '2026-02-30';
  }),
  invoice((i) => {
    i.seller.taxCode = VALID_CODE;
    i.source = 'ai';
  }),
  // The signature verification (#674): verified, each reason, and an answer from a sandbox without it.
  invoice((i) => {
    i.signature = { status: 'verified', reason: null, signer: 'CÔNG TY TNHH DỊCH VỤ MẪU', issuer: 'CA', signedAt: '2026-09-15T03:00:00.000Z' };
  }),
  ...SIGNATURE_REASONS.map((reason) =>
    invoice((i) => {
      i.signature = { status: 'unverified', reason, signer: null, issuer: null, signedAt: null };
    }),
  ),
  invoice((i) => {
    delete i.signature;
  }),
  invoice((i) => {
    delete i.signature;
    i.hasSignature = false;
  }),
];
// The extraction job adds this one (modules/finance/src/extract.ts).
const DUPLICATE: InvoiceCheck = { id: 'duplicate', status: 'fail', code: 'duplicate.found', message: 'Hóa đơn này đã có trong Inbox hoặc đã ghi sổ' };

describe('invoice check codes', () => {
  // And these, for a replacement or an adjustment invoice whose original is in the books or not (#916).
  const related = (kind: 'replacement' | 'adjustment', documentId: string | null) =>
    relatedCheck({ kind, template: '1', series: 'C26TAB', number: '1234', issueDate: '2026-09-15', documentId });
  const ORIGINAL = '00000000-0000-7000-8000-000000000001';
  const checks = [
    ...VARIANTS.flatMap((v) => checkInvoice(v, '2026-10-13')),
    DUPLICATE,
    related('replacement', ORIGINAL),
    related('adjustment', ORIGINAL),
    related('replacement', null),
    related('adjustment', null),
    // And when a purchase invoice names another company's tax code as buyer (#899).
    buyerTaxCodeCheck(VALID_CODE, '0101234564')!,
    // And the reviser this one, for a rate the accountant entered (#918).
    enteredRateCheck('USD', '25450'),
    // And the account check (#2091): lines no rule matched, and every line with its account.
    ...[[{ lineNo: 1, account: '000' }], [{ lineNo: 1, account: '6422' }]].map((lines) => classificationCheck(lines)!),
    // And the anomaly flags (#2380): a bank account the vendor never used, an unusual amount, a unit price that jumped.
    // And the pay run's cash flag (#2532), supplier cash limit warning (#6644) and plain-voucher payroll payable warning (#2793).
    payrollCashCheck(3)!,
    supplierCashCheck({ type: 'cash_payment', date: '2026-09-20', amount: '5000000', isSupplier: true, lines: [{ account: '331' }] })!,
    payrollLiabilityCheck(['334'])!,
    // And the cash book going below zero on a cash payment (#6769).
    negativeCashCheck({ account: '1111', day: '2026-10-05', balance: '-1000000' }),
    ...anomalyChecks(
      { sellerBankAccount: '0987654321', total: '5000000', lines: [{ description: 'Giấy A4', unitPrice: '90000' }] },
      { totals: ['1000000', '1000000', '1000000', '1000000', '1000000'], prices: [{ description: 'Giấy A4', unitPrice: '60000' }], bankAccounts: ['0011000000000'] },
    ),
    // And the new-seller unverified bank-account flag (#6772).
    ...anomalyChecks({ sellerBankAccount: '0987654321', total: '1000000', lines: [], signatureStatus: 'not_applicable' }, null),
  ];

  it('gives every check a listed code named after its id, and fits the stored check schema', () => {
    for (const check of checks) {
      expect(INVOICE_CHECK_CODES, check.code).toContain(check.code);
      expect(check.code.startsWith(`${check.id}.`), check.code).toBe(true);
      expect(zCheck.safeParse(check).success, check.code).toBe(true);
    }
  });

  it('writes every listed code, so the list holds no wording nothing uses', () => {
    expect(new Set(checks.map((c) => c.code))).toEqual(new Set(INVOICE_CHECK_CODES));
  });

  it('carries the values of the sentence as parameters', () => {
    const byCode = new Map(checks.map((c) => [c.code, c]));
    expect(byCode.get('currency.unsupported')?.params).toEqual({ currency: 'USD' });
    expect(byCode.get('currency.converted')?.params).toEqual({ currency: 'USD', rate: '25450' });
    expect(byCode.get('currency.rate_entered')?.params).toEqual({ currency: 'USD', rate: '25450' });
    expect(byCode.get('lines_sum.mismatch')?.params).toEqual({ lines: expect.any(String), subtotal: '1' });
    expect(byCode.get('seller_tax_code.ok')?.params).toEqual({ taxCode: VALID_CODE });
    expect(byCode.get('buyer_tax_code.other')?.params).toEqual({ taxCode: VALID_CODE });
    expect(byCode.get('issue_date.ok')?.params).toEqual({ date: parsed.issueDate });
    expect(byCode.get('amount_scale.fraction')?.params).toEqual({ amount: '1980000.5' });
    expect(byCode.get('amount_scale.rounded')?.params).toEqual({ amount: '1000000.4', difference: '1', line: '1' });
    expect(byCode.get('amount_scale.rounded_even')?.params).toEqual({ amount: '1000000.4' });
  });

  it('warns of a VND invoice rounded to the dong, fails one that cannot be, and says nothing of a foreign or a whole-dong one (#1282, #2235)', () => {
    const scale = (i: ParsedInvoice) => checkInvoice(i, '2026-10-13').filter((c) => c.id === 'amount_scale');
    expect(scale(invoice())).toEqual([]);
    expect(scale(invoice((i) => (i.lines[0]!.amount = `${i.lines[0]!.amount}.0000`)))).toEqual([]);
    expect(scale(invoice((i) => (i.lines[0]!.amount = `${i.lines[0]!.amount}.25`)))).toMatchObject([{ status: 'warn', code: 'amount_scale.rounded_even' }]);
    expect(scale(invoice((i) => (i.vatTotal = `${i.vatTotal}.5`)))).toMatchObject([{ status: 'fail', code: 'amount_scale.fraction' }]);
    expect(
      scale(
        invoice((i) => {
          i.currency = 'USD';
          i.exchangeRate = '25450';
          i.total = '100.25';
        }),
      ),
    ).toEqual([]);
  });

  it('shows only the start of a currency that is not a code, so the check always fits its schema', () => {
    const [check] = checkInvoice(invoice((i) => (i.currency = 'X'.repeat(2000))), '2026-10-13');
    expect(check).toMatchObject({ id: 'currency', params: { currency: 'X'.repeat(20) } });
    expect(zCheck.safeParse(check).success).toBe(true);
  });
});
