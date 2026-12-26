// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic bank-feed and payment-collection quote matcher unit tests (#6822).
// Verifies exact decimal amount + whole-token unique transfer code matching and strict
// zero-proposal behaviour on partial amounts, non-VND quotes, and ambiguous inputs.
import { describe, expect, it } from 'vitest';
import type { FinanceQuotePaymentMatchCandidate } from '@ludy/kernel-contract';
import { matchQuoteBankCredits, type QuoteMatchBankLine, type QuoteMatchPaidIntent } from '../src/index.ts';

const LE1 = '00000000-0000-7000-8000-000000000001';
const LE2 = '00000000-0000-7000-8000-000000000002';
const Q1 = '00000000-0000-7000-8000-000000000011';
const Q2 = '00000000-0000-7000-8000-000000000012';
const BL1 = '00000000-0000-7000-8000-000000000101';
const BL2 = '00000000-0000-7000-8000-000000000102';
const PI1 = '00000000-0000-7000-8000-000000000201';
const PI2 = '00000000-0000-7000-8000-000000000202';

const quote = (over: Partial<FinanceQuotePaymentMatchCandidate> = {}): FinanceQuotePaymentMatchCandidate => ({
  quoteId: Q1,
  issuerEntityId: LE1,
  paymentCode: 'LDYQABCD2345',
  total: '3300000',
  currency: 'VND',
  sentOn: '2026-12-10',
  ...over,
});

const bankLine = (over: Partial<QuoteMatchBankLine> = {}): QuoteMatchBankLine => ({
  id: BL1,
  legalEntityId: LE1,
  valueDate: '2026-12-12',
  amount: '3300000.0000',
  description: 'MBVCB.123456.Chuyen khoan thanh toan LDYQABCD2345',
  reference: null,
  ambiguous: false,
  ...over,
});

const paidIntent = (over: Partial<QuoteMatchPaidIntent> = {}): QuoteMatchPaidIntent => ({
  id: PI1,
  legalEntityId: LE1,
  referenceId: Q1,
  amount: '3300000.0000',
  paidAmount: '3300000.0000',
  currency: 'VND',
  paidOn: '2026-12-12',
  ...over,
});

describe('matchQuoteBankCredits (#6822)', () => {
  it('matches exact decimal amount and exact whole-token unique transfer code (case-insensitive)', () => {
    const matches = matchQuoteBankCredits(
      [quote()],
      [bankLine({ description: 'Khach tra tien bao gia ldyqabcd2345 - cam on' })],
      [],
    );
    expect(matches).toEqual([
      {
        quoteId: Q1,
        source: 'bank_feed',
        refId: BL1,
        amount: '3300000',
        matchedOn: '2026-12-12',
      },
    ]);
  });

  it('matches transfer code found in bank reference column as well', () => {
    const matches = matchQuoteBankCredits(
      [quote()],
      [bankLine({ description: 'Chuyen khoan nhanh NAPAS 247', reference: 'REF-LDYQABCD2345' })],
      [],
    );
    expect(matches).toHaveLength(1);
    expect(matches[0]?.refId).toBe(BL1);
  });

  it('proposes nothing for partial payments, overpayments, debits, wrong entity, or pre-send dates', () => {
    expect(matchQuoteBankCredits([quote()], [bankLine({ amount: '3299999' })], [])).toEqual([]);
    expect(matchQuoteBankCredits([quote()], [bankLine({ amount: '3300001' })], [])).toEqual([]);
    expect(matchQuoteBankCredits([quote()], [bankLine({ amount: '-3300000' })], [])).toEqual([]);
    expect(matchQuoteBankCredits([quote()], [bankLine({ legalEntityId: LE2 })], [])).toEqual([]);
    expect(matchQuoteBankCredits([quote()], [bankLine({ valueDate: '2026-12-09' })], [])).toEqual([]);
  });

  it('proposes nothing on substring/prefix token collisions or ambiguous bank lines', () => {
    expect(matchQuoteBankCredits([quote()], [bankLine({ description: 'CK XLDYQABCD2345' })], [])).toEqual([]);
    expect(matchQuoteBankCredits([quote()], [bankLine({ description: 'CK LDYQABCD23459' })], [])).toEqual([]);
    expect(matchQuoteBankCredits([quote()], [bankLine({ ambiguous: true })], [])).toEqual([]);
  });

  it('proposes nothing when a bank line mentions two transfer codes or two credits match the same quote', () => {
    const q1 = quote({ quoteId: Q1, paymentCode: 'LDYQABCD2345' });
    const q2 = quote({ quoteId: Q2, paymentCode: 'LDYQEFGH6789' });
    // Multi-code bank line is ambiguous -> neither quote matches.
    expect(
      matchQuoteBankCredits([q1, q2], [bankLine({ description: 'CK LDYQABCD2345 va LDYQEFGH6789' })], []),
    ).toEqual([]);
    // Even if second code is unknown, a bank line carrying two LDYQ codes is ambiguous -> proposes nothing.
    expect(
      matchQuoteBankCredits([q1], [bankLine({ description: 'CK LDYQABCD2345 LDYQZZZZ9999' })], []),
    ).toEqual([]);
    // Two distinct bank lines matching the same quote -> ambiguous -> proposes nothing.
    expect(
      matchQuoteBankCredits(
        [q1],
        [
          bankLine({ id: BL1, valueDate: '2026-12-12' }),
          bankLine({ id: BL2, valueDate: '2026-12-13' }),
        ],
        [],
      ),
    ).toEqual([]);
  });

  it('matches exact paid payment_collection_intent and rejects partial or ambiguous intents', () => {
    expect(matchQuoteBankCredits([quote()], [], [paidIntent()])).toEqual([
      {
        quoteId: Q1,
        source: 'payment_collection',
        refId: PI1,
        amount: '3300000',
        matchedOn: '2026-12-12',
      },
    ]);
    // Matches by paymentCode as referenceId too.
    expect(matchQuoteBankCredits([quote()], [], [paidIntent({ referenceId: 'LDYQABCD2345' })])).toHaveLength(1);
    // Partial paidAmount -> proposes nothing.
    expect(matchQuoteBankCredits([quote()], [], [paidIntent({ paidAmount: '1000000' })])).toEqual([]);
    // Non-VND intent -> proposes nothing.
    expect(matchQuoteBankCredits([quote()], [], [paidIntent({ currency: 'USD' })])).toEqual([]);
    // Two paid intents for the same quote -> ambiguous -> proposes nothing.
    expect(
      matchQuoteBankCredits([quote()], [], [paidIntent({ id: PI1 }), paidIntent({ id: PI2 })]),
    ).toEqual([]);
  });

  it('handles dual-rail settlement cleanly: prefers payment_collection within 1 day, rejects >1 day apart as ambiguous', () => {
    const sameDay = matchQuoteBankCredits(
      [quote()],
      [bankLine({ valueDate: '2026-12-12' })],
      [paidIntent({ paidOn: '2026-12-12' })],
    );
    expect(sameDay).toEqual([
      {
        quoteId: Q1,
        source: 'payment_collection',
        refId: PI1,
        amount: '3300000',
        matchedOn: '2026-12-12',
      },
    ]);

    const fiveDaysApart = matchQuoteBankCredits(
      [quote()],
      [bankLine({ valueDate: '2026-12-17' })],
      [paidIntent({ paidOn: '2026-12-12' })],
    );
    expect(fiveDaysApart).toEqual([]);
  });
});
