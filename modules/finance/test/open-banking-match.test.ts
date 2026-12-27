// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for deterministic Open Banking & Tingee VA reconciliation matcher (issue #13002, Wave 27-3).
// Verifies strict ISO 4217 currency equality, exact decimal.js arithmetic, Tingee VA/intent codes,
// recurring/sales invoice refs, Stripe/Wise net-of-fee splits, and Plaid/GoCardless 5-day windows.
import { describe, expect, it } from 'vitest';
import {
  OPEN_BANKING_DATE_WINDOW_DAYS,
  currenciesMatch,
  detectOpenBankingProvider,
  matchOpenBankingLine,
  matchesOpenBankingInvoiceRef,
  normalizeIsoCurrency,
  type OpenBankingIntentCandidate,
  type OpenBankingInvoiceCandidate,
  type OpenBankingPartyCandidate,
} from '../src/domain/open-banking-match.ts';
import { detectBankFeeGatewayHint, scoreFeeSettlementCandidate } from '../src/domain/bank-fee-settlement.ts';

const P1 = '00000000-0000-7000-8000-000000000001';
const P2 = '00000000-0000-7000-8000-000000000002';
const I1 = '00000000-0000-7000-8000-000000000101';
const I2 = '00000000-0000-7000-8000-000000000102';

const parties: OpenBankingPartyCandidate[] = [
  { id: P1, name: 'Acme Cloud Services Ltd', taxCode: null },
  { id: P2, name: 'Cong ty TNHH Hoa Binh', taxCode: '0101234564' },
];

describe('open-banking-match domain (#13002)', () => {
  it('enforces strict ISO 4217 currency normalization and equality', () => {
    expect(normalizeIsoCurrency(' usd ')).toBe('USD');
    expect(normalizeIsoCurrency('vnd')).toBe('VND');
    expect(normalizeIsoCurrency('US')).toBeNull();
    expect(normalizeIsoCurrency('USD1')).toBeNull();
    expect(normalizeIsoCurrency('')).toBeNull();

    expect(currenciesMatch('USD', 'usd')).toBe(true);
    expect(currenciesMatch('USD', 'EUR')).toBe(false);
    expect(currenciesMatch('VND', 'USD')).toBe(false);
    expect(currenciesMatch('USD', null)).toBe(false);
  });

  it('detects Open Banking and Tingee providers deterministically', () => {
    expect(detectOpenBankingProvider('TINGEE VA 9988776655 THANH TOAN')).toBe('tingee');
    expect(detectOpenBankingProvider('STRIPE PAYOUT po_1AbCdEfGhIj')).toBe('stripe');
    expect(detectOpenBankingProvider('WISE BUSINESS TRANSFER TW-99887766')).toBe('wise');
    expect(detectOpenBankingProvider('GOCARDLESS DIRECT DEBIT GC-123456')).toBe('gocardless');
    expect(detectOpenBankingProvider('PLAID ACH CREDIT ACME CLOUD')).toBe('plaid');
    expect(detectOpenBankingProvider('CHUYEN KHOAN THUONG MAI')).toBeNull();
  });

  it('matches Tingee VA and payment-collection intent codes with exact amount and currency', () => {
    const intents: OpenBankingIntentCandidate[] = [
      {
        id: I1,
        partyId: P2,
        provider: 'tingee',
        amount: '2500000',
        currency: 'VND',
        virtualAccountNumber: '963852741001',
        providerIntentId: 'TNG-884422',
        description: 'LDYDH88442201',
      },
    ];

    // Match by VA number in counterpartyAccount
    const byCounterparty = matchOpenBankingLine({
      line: {
        date: '2026-12-10',
        description: 'TINGEE THU HO KHACH HANG',
        amount: '2500000',
        currency: 'VND',
        counterpartyAccount: '963852741001',
      },
      parties,
      invoices: [],
      intents,
    });
    expect(byCounterparty.suggested).toMatchObject({
      rule: 'tingee_va_intent',
      provider: 'tingee',
      partyId: P2,
      confidence: 'high',
      score: '0.96',
      currency: 'VND',
      intentId: I1,
    });

    // Match by providerIntentId in bank reference
    const byProviderRef = matchOpenBankingLine({
      line: {
        date: '2026-12-10',
        description: 'THU HO QR',
        reference: 'TNG-884422',
        amount: '2500000',
        currency: 'VND',
      },
      parties,
      invoices: [],
      intents,
    });
    expect(byProviderRef.suggested?.rule).toBe('tingee_va_intent');
    expect(byProviderRef.suggested?.intentId).toBe(I1);

    // Refuse cross-currency mismatch even when reference & numeric amount match
    const crossCurrency = matchOpenBankingLine({
      line: {
        date: '2026-12-10',
        description: 'TINGEE TNG-884422',
        amount: '2500000',
        currency: 'USD',
      },
      parties,
      invoices: [],
      intents,
    });
    expect(crossCurrency.suggested).toBeNull();
    expect(crossCurrency.candidates).toEqual([]);

    // Refuse ambiguous multi-party intent match (choose nobody)
    const ambiguous = matchOpenBankingLine({
      line: {
        date: '2026-12-10',
        description: 'TINGEE TNG-884422',
        amount: '2500000',
        currency: 'VND',
      },
      parties,
      invoices: [],
      intents: [
        ...intents,
        {
          id: I2,
          partyId: P1,
          provider: 'tingee',
          amount: '2500000',
          currency: 'VND',
          providerIntentId: 'TNG-884422',
        },
      ],
    });
    expect(ambiguous.suggested).toBeNull();
    expect(ambiguous.candidates).toHaveLength(2);
    expect(ambiguous.candidates[0]?.confidence).toBe('low');
  });

  it('matches recurring and sales invoice references with exact ISO 4217 decimal amounts and refuses cross-currency', () => {
    expect(matchesOpenBankingInvoiceRef('WISE PAYMENT INV-2026-0042', '', 'INV-2026-0042')).toBe(true);
    expect(matchesOpenBankingInvoiceRef('REC-2026-12 MONTHLY RETAINER', 'REC', '2026-12')).toBe(true);
    expect(matchesOpenBankingInvoiceRef('TT HD 0000123', '1C26TAA', '00000123')).toBe(true);

    const invoices: OpenBankingInvoiceCandidate[] = [
      {
        id: I1,
        partyId: P1,
        series: '',
        number: 'INV-2026-0042',
        date: '2026-12-01',
        total: '1250.50',
        currency: 'USD',
        isRecurring: true,
      },
      {
        id: I2,
        partyId: P2,
        series: '',
        number: 'INV-2026-0042',
        date: '2026-12-01',
        total: '1250.50',
        currency: 'EUR',
      },
    ];

    const usdMatch = matchOpenBankingLine({
      line: {
        date: '2026-12-03',
        description: 'WISE TRANSFER INV-2026-0042',
        amount: '1250.50',
        currency: 'USD',
      },
      parties,
      invoices,
    });
    expect(usdMatch.suggested).toMatchObject({
      rule: 'invoice_ref_exact',
      provider: 'wise',
      partyId: P1,
      confidence: 'high',
      score: '0.95',
      currency: 'USD',
      invoice: { id: I1, series: '', number: 'INV-2026-0042' },
    });

    // Cross-currency GBP line must match neither USD nor EUR invoice
    const gbpLine = matchOpenBankingLine({
      line: {
        date: '2026-12-03',
        description: 'WISE TRANSFER INV-2026-0042',
        amount: '1250.50',
        currency: 'GBP',
      },
      parties,
      invoices,
    });
    expect(gbpLine.suggested).toBeNull();
    expect(gbpLine.candidates).toEqual([]);
  });

  it('detects Stripe and Wise gross-minus-fee splits within tolerance using exact decimal arithmetic', () => {
    const invoices: OpenBankingInvoiceCandidate[] = [
      {
        id: I1,
        partyId: P1,
        series: '',
        number: 'INV-2026-0099',
        date: '2026-12-01',
        total: '1000.00',
        currency: 'USD',
      },
    ];

    // AR inflow: $1000.00 invoice, $985.50 Stripe payout -> $14.50 fee (1.45% <= 2% tolerance)
    const stripeRes = matchOpenBankingLine({
      line: {
        date: '2026-12-04',
        description: 'STRIPE PAYOUT po_1AbCdEf99 ACME CLOUD SERVICES INV-2026-0099',
        amount: '985.50',
        currency: 'USD',
      },
      parties,
      invoices,
    });
    // Fee split is surfaced in feeSplitCandidates, never auto-suggested as a 2-line exact match
    expect(stripeRes.suggested).toBeNull();
    expect(stripeRes.feeSplitCandidates).toHaveLength(1);
    expect(stripeRes.feeSplitCandidates[0]).toMatchObject({
      rule: 'gateway_fee_split',
      provider: 'stripe',
      partyId: P1,
      confidence: 'high',
      score: '0.90',
      currency: 'USD',
      feeSplit: {
        invoiceOpenAmount: '1000',
        bankAmount: '985.5',
        feeAmount: '14.5',
        feeRatePct: '1.45',
        toleranceMax: '20',
      },
    });

    // Out-of-tolerance fee ($35 on $1000 = 3.5% > default 2%) rejected under default tolerance
    const overTolerance = matchOpenBankingLine({
      line: {
        date: '2026-12-04',
        description: 'STRIPE PAYOUT po_1AbCdEf99 INV-2026-0099',
        amount: '965.00',
        currency: 'USD',
      },
      parties,
      invoices,
    });
    expect(overTolerance.feeSplitCandidates).toEqual([]);

    // Accepted when explicit custom toleranceRate ('0.04') is configured
    const customTolerance = matchOpenBankingLine({
      line: {
        date: '2026-12-04',
        description: 'STRIPE PAYOUT po_1AbCdEf99 INV-2026-0099',
        amount: '965.00',
        currency: 'USD',
      },
      parties,
      invoices,
      options: { toleranceRate: '0.04' },
    });
    expect(customTolerance.feeSplitCandidates).toHaveLength(1);
    expect(customTolerance.feeSplitCandidates[0]?.feeSplit?.feeAmount).toBe('35');

    // Cross-currency EUR line refused even if numeric fee is within tolerance
    const wrongCurrency = matchOpenBankingLine({
      line: {
        date: '2026-12-04',
        description: 'WISE TRANSFER ACME CLOUD SERVICES INV-2026-0099',
        amount: '985.50',
        currency: 'EUR',
      },
      parties,
      invoices,
    });
    expect(wrongCurrency.feeSplitCandidates).toEqual([]);

    // Verify bank-fee-settlement gateway hint & scoring integration for Stripe & Wise
    expect(detectBankFeeGatewayHint('STRIPE PAYOUT po_1AbCdEf99')).toBe('stripe');
    expect(detectBankFeeGatewayHint('WISE BUSINESS TRANSFER TW-123456')).toBe('wise');
    const scoredStripe = scoreFeeSettlementCandidate({
      bankDescription: 'STRIPE PAYOUT ACME CLOUD SERVICES',
      invoiceNumber: 'INV-2026-0099',
      invoiceSeries: '',
      partyTaxCode: null,
      partyName: 'Acme Cloud Services Ltd',
      feeRatePct: '1.45',
      candidateCountForLine: 1,
      candidateCountForDocument: 1,
      hasLdyTagMatch: false,
    });
    expect(scoredStripe.confidence).toBe('high');
    expect(scoredStripe.reasons).toContain('stripe_fee_split');
  });

  it('matches Plaid and GoCardless counterparty + exact amount within 5-day date window and rejects >5 days', () => {
    expect(OPEN_BANKING_DATE_WINDOW_DAYS).toBe(5);
    const invoices: OpenBankingInvoiceCandidate[] = [
      {
        id: I1,
        partyId: P1,
        series: '',
        number: 'INV-9001',
        date: '2026-12-10',
        total: '499.99',
        currency: 'GBP',
      },
    ];

    // 5 days apart -> accepted
    const withinWindow = matchOpenBankingLine({
      line: {
        date: '2026-12-15',
        description: 'GOCARDLESS DIRECT DEBIT ACME CLOUD SERVICES',
        amount: '499.99',
        currency: 'GBP',
      },
      parties,
      invoices,
    });
    expect(withinWindow.suggested).toMatchObject({
      rule: 'counterparty_amount_window',
      provider: 'gocardless',
      partyId: P1,
      confidence: 'medium',
      score: '0.82',
      currency: 'GBP',
      daysApart: 5,
    });

    // 6 days apart -> rejected
    const outsideWindow = matchOpenBankingLine({
      line: {
        date: '2026-12-16',
        description: 'PLAID ACH CREDIT ACME CLOUD SERVICES',
        amount: '499.99',
        currency: 'GBP',
      },
      parties,
      invoices,
    });
    expect(outsideWindow.suggested).toBeNull();
    expect(outsideWindow.candidates).toEqual([]);

    // Cross-currency USD line within 2 days -> rejected
    const crossCurrency = matchOpenBankingLine({
      line: {
        date: '2026-12-12',
        description: 'PLAID ACH CREDIT ACME CLOUD SERVICES',
        amount: '499.99',
        currency: 'USD',
      },
      parties,
      invoices,
    });
    expect(crossCurrency.suggested).toBeNull();
  });
});
