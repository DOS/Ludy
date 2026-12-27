// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { matchOrderBankCredits, type OrderMatchBankLine, type OrderMatchPaidIntent } from '../src/order-payment-match.ts';
import { zFinanceOrderPaymentMatchCandidate, type FinanceOrderPaymentMatchCandidate } from '@ludy/kernel-contract';

const LE = '01900000-0000-7000-8000-000000000010';
const OTHER_LE = '01900000-0000-7000-8000-000000000011';
const ORDER_A = '01900000-0000-7000-8000-000000000101';
const ORDER_B = '01900000-0000-7000-8000-000000000102';
const QUOTE_A = '01900000-0000-7000-8000-000000000201';
const LINE_1 = '01900000-0000-7000-8000-000000000301';
const LINE_2 = '01900000-0000-7000-8000-000000000302';
const INTENT_1 = '01900000-0000-7000-8000-000000000401';

const baseOrder: FinanceOrderPaymentMatchCandidate = {
  orderId: ORDER_A,
  quoteId: QUOTE_A,
  issuerEntityId: LE,
  currency: 'VND',
  total: '2200000.0000',
  paymentCode: 'LDYDHABCD2345',
  confirmedOn: '2026-12-10',
};

describe('matchOrderBankCredits (#12303)', () => {
  it('matches exact VND amount + exact whole LDYDH token in same legal entity on or after confirmedOn', () => {
    const bankLines: OrderMatchBankLine[] = [
      {
        id: LINE_1,
        legalEntityId: LE,
        valueDate: '2026-12-10',
        amount: '2200000',
        description: 'CHUYEN KHOAN ldydhabcd2345 THANH TOAN',
        reference: null,
        ambiguous: false,
      },
    ];
    expect(matchOrderBankCredits([baseOrder], bankLines, [])).toEqual([
      {
        orderId: ORDER_A,
        source: 'bank_feed',
        refId: LINE_1,
        amount: '2200000',
        matchedOn: '2026-12-10',
      },
    ]);
  });

  it('refuses partial amounts, wrong entity, earlier dates, ambiguous lines, substring tokens, or multi-code lines', () => {
    const badLines: OrderMatchBankLine[] = [
      { id: LINE_1, legalEntityId: LE, valueDate: '2026-12-10', amount: '2199999', description: 'LDYDHABCD2345', reference: null, ambiguous: false },
      { id: LINE_1, legalEntityId: OTHER_LE, valueDate: '2026-12-10', amount: '2200000', description: 'LDYDHABCD2345', reference: null, ambiguous: false },
      { id: LINE_1, legalEntityId: LE, valueDate: '2026-12-09', amount: '2200000', description: 'LDYDHABCD2345', reference: null, ambiguous: false },
      { id: LINE_1, legalEntityId: LE, valueDate: '2026-12-10', amount: '2200000', description: 'LDYDHABCD2345', reference: null, ambiguous: true },
      { id: LINE_1, legalEntityId: LE, valueDate: '2026-12-10', amount: '2200000', description: 'XLDYDHABCD2345Y', reference: null, ambiguous: false },
      { id: LINE_1, legalEntityId: LE, valueDate: '2026-12-10', amount: '2200000', description: 'LDYDHABCD2345 LDYDHZZZZ9999', reference: null, ambiguous: false },
    ];
    for (const line of badLines) {
      expect(matchOrderBankCredits([baseOrder], [line], [])).toEqual([]);
    }
  });

  it('refuses when two credits match the same order (zero ambiguity)', () => {
    const bankLines: OrderMatchBankLine[] = [
      { id: LINE_1, legalEntityId: LE, valueDate: '2026-12-10', amount: '2200000', description: 'LDYDHABCD2345', reference: null, ambiguous: false },
      { id: LINE_2, legalEntityId: LE, valueDate: '2026-12-11', amount: '2200000', description: 'LDYDHABCD2345', reference: null, ambiguous: false },
    ];
    expect(matchOrderBankCredits([baseOrder], bankLines, [])).toEqual([]);
  });

  it('matches paid sales_order and linked quote payment_collection_intent rows strictly on exact VND total', () => {
    const salesOrderIntent: OrderMatchPaidIntent = {
      id: INTENT_1,
      legalEntityId: LE,
      referenceKind: 'sales_order',
      referenceId: ORDER_A,
      amount: '2200000',
      paidAmount: '2200000',
      currency: 'VND',
      paidOn: '2026-12-12',
    };
    expect(matchOrderBankCredits([baseOrder], [], [salesOrderIntent])).toEqual([
      {
        orderId: ORDER_A,
        source: 'payment_collection',
        refId: INTENT_1,
        amount: '2200000',
        matchedOn: '2026-12-12',
      },
    ]);

    const quoteIntent: OrderMatchPaidIntent = {
      ...salesOrderIntent,
      referenceKind: 'quote',
      referenceId: QUOTE_A,
    };
    expect(matchOrderBankCredits([baseOrder], [], [quoteIntent])).toEqual([
      {
        orderId: ORDER_A,
        source: 'payment_collection',
        refId: INTENT_1,
        amount: '2200000',
        matchedOn: '2026-12-12',
      },
    ]);

    const orderWithQuoteCode: FinanceOrderPaymentMatchCandidate = {
      ...baseOrder,
      quotePaymentCode: 'LDYQ12345678',
    };
    const quoteCodeIntent: OrderMatchPaidIntent = {
      ...salesOrderIntent,
      referenceKind: 'quote',
      referenceId: 'LDYQ12345678',
    };
    expect(matchOrderBankCredits([orderWithQuoteCode], [], [quoteCodeIntent])).toEqual([
      {
        orderId: ORDER_A,
        source: 'payment_collection',
        refId: INTENT_1,
        amount: '2200000',
        matchedOn: '2026-12-12',
      },
    ]);

    expect(zFinanceOrderPaymentMatchCandidate.safeParse({ ...baseOrder, orderId: ORDER_B, currency: 'USD' }).success).toBe(false);
    const nonVndOrder = { ...baseOrder, orderId: ORDER_B, currency: 'USD' } as unknown as FinanceOrderPaymentMatchCandidate;
    expect(matchOrderBankCredits([nonVndOrder], [], [salesOrderIntent])).toEqual([]);
  });
});
