// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  extractBookingDepositTransferCodes,
  matchBookingDepositCredits,
  pairTingeeReceiptsWithBankLines,
  type BookingDepositMatchBankLine,
  type BookingDepositMatchPaidIntent,
} from '../src/booking-deposit-match.ts';

const ENTITY_A = '00000000-0000-7000-8000-000000000010';
const ENTITY_B = '00000000-0000-7000-8000-000000000020';
const BOOKING_1 = '00000000-0000-7000-8000-000000000101';
const BOOKING_2 = '00000000-0000-7000-8000-000000000102';
const LINE_1 = '00000000-0000-7000-8000-000000000201';
const LINE_2 = '00000000-0000-7000-8000-000000000202';
const INTENT_1 = '00000000-0000-7000-8000-000000000301';

describe('booking deposit deterministic credit matching (#12388)', () => {
  it('extracts exact whole-token LDYDL[A-Z0-9]{8} codes across Vietnamese description & reference', () => {
    expect([...extractBookingDepositTransferCodes('Chuyen khoan dat coc ldyDLAbCd1234', null)]).toEqual(['LDYDLABCD1234']);
    // Rejects embedded longer alphanumeric tokens
    expect([...extractBookingDepositTransferCodes('XLDYDLABCD1234Y', null)]).toEqual([]);
    // Extracts multiple distinct codes so caller can reject ambiguous multi-code lines
    expect([...extractBookingDepositTransferCodes('LDYDLABCD1234 va LDYDLWXYZ5678', null)].sort()).toEqual([
      'LDYDLABCD1234',
      'LDYDLWXYZ5678',
    ]);
  });

  it('matches exact VND amount and unique LDYDL code from bank feed', () => {
    const bookings = [
      { bookingId: BOOKING_1, legalEntityId: ENTITY_A, paymentCode: 'LDYDLABCD1234', amount: '200000.0000', currency: 'VND' as const, createdOn: '2026-12-20' },
    ];
    const lines: BookingDepositMatchBankLine[] = [
      { id: LINE_1, legalEntityId: ENTITY_A, valueDate: '2026-12-20', amount: '200000', description: 'DAT COC LDYDLABCD1234', reference: null, ambiguous: false },
    ];
    expect(matchBookingDepositCredits(bookings, lines, [])).toEqual([
      { bookingId: BOOKING_1, source: 'bank_feed', refId: LINE_1, amount: '200000', matchedOn: '2026-12-20' },
    ]);
  });

  it('rejects partial amount, pre-booking date, wrong legal entity, ambiguous line, multi-code line, and multi-credit booking', () => {
    const bookings = [
      { bookingId: BOOKING_1, legalEntityId: ENTITY_A, paymentCode: 'LDYDLABCD1234', amount: '200000', currency: 'VND' as const, createdOn: '2026-12-20' },
    ];
    expect(
      matchBookingDepositCredits(
        bookings,
        [{ id: LINE_1, legalEntityId: ENTITY_A, valueDate: '2026-12-20', amount: '199999', description: 'LDYDLABCD1234', reference: null, ambiguous: false }],
        [],
      ),
    ).toEqual([]);
    expect(
      matchBookingDepositCredits(
        bookings,
        [{ id: LINE_1, legalEntityId: ENTITY_A, valueDate: '2026-12-19', amount: '200000', description: 'LDYDLABCD1234', reference: null, ambiguous: false }],
        [],
      ),
    ).toEqual([]);
    expect(
      matchBookingDepositCredits(
        bookings,
        [{ id: LINE_1, legalEntityId: ENTITY_B, valueDate: '2026-12-20', amount: '200000', description: 'LDYDLABCD1234', reference: null, ambiguous: false }],
        [],
      ),
    ).toEqual([]);
    expect(
      matchBookingDepositCredits(
        bookings,
        [{ id: LINE_1, legalEntityId: ENTITY_A, valueDate: '2026-12-20', amount: '200000', description: 'LDYDLABCD1234', reference: null, ambiguous: true }],
        [],
      ),
    ).toEqual([]);
    expect(
      matchBookingDepositCredits(
        bookings,
        [{ id: LINE_1, legalEntityId: ENTITY_A, valueDate: '2026-12-20', amount: '200000', description: 'LDYDLABCD1234 LDYDLZZZZ9999', reference: null, ambiguous: false }],
        [],
      ),
    ).toEqual([]);
    // Two matching bank lines for the same booking -> ambiguous, propose nothing
    expect(
      matchBookingDepositCredits(
        bookings,
        [
          { id: LINE_1, legalEntityId: ENTITY_A, valueDate: '2026-12-20', amount: '200000', description: 'LDYDLABCD1234', reference: null, ambiguous: false },
          { id: LINE_2, legalEntityId: ENTITY_A, valueDate: '2026-12-21', amount: '200000', description: 'LDYDLABCD1234', reference: null, ambiguous: false },
        ],
        [],
      ),
    ).toEqual([]);
  });

  it('matches live paid Tingee deposit intent and prefers it over same-day bank feed without double-matching', () => {
    const bookings = [
      { bookingId: BOOKING_1, legalEntityId: ENTITY_A, paymentCode: 'LDYDLABCD1234', amount: '200000', currency: 'VND' as const, createdOn: '2026-12-20' },
      { bookingId: BOOKING_2, legalEntityId: ENTITY_A, paymentCode: 'LDYDLWXYZ5678', amount: '300000', currency: 'VND' as const, createdOn: '2026-12-20' },
    ];
    const lines: BookingDepositMatchBankLine[] = [
      { id: LINE_1, legalEntityId: ENTITY_A, valueDate: '2026-12-20', amount: '200000', description: 'LDYDLABCD1234', reference: null, ambiguous: false },
    ];
    const intents: BookingDepositMatchPaidIntent[] = [
      { id: INTENT_1, legalEntityId: ENTITY_A, referenceKind: 'deposit', referenceId: BOOKING_1, amount: '200000', paidAmount: '200000', currency: 'VND', paidOn: '2026-12-20' },
    ];
    expect(matchBookingDepositCredits(bookings, lines, intents)).toEqual([
      { bookingId: BOOKING_1, source: 'payment_collection', refId: INTENT_1, amount: '200000', matchedOn: '2026-12-20', pairedBankLineId: LINE_1 },
    ]);
    // Partial paid intent never matches
    expect(
      matchBookingDepositCredits(bookings, [], [
        { id: INTENT_1, legalEntityId: ENTITY_A, referenceKind: 'deposit', referenceId: BOOKING_1, amount: '200000', paidAmount: '100000', currency: 'VND', paidOn: '2026-12-20' },
      ]),
    ).toEqual([]);
  });

  it('pairs Tingee receipts (full, partial, multi-partial, real duplicate, weekend settlement up to 5 days) with settlement bank lines', () => {
    const LINE_3 = '00000000-0000-7000-8000-000000000203';
    const bookings = [
      { bookingId: BOOKING_1, legalEntityId: ENTITY_A, paymentCode: 'LDYDLABCD1234', amount: '200000', currency: 'VND' as const, createdOn: '2026-12-19' },
    ];
    const intentKey = `${BOOKING_1}:${INTENT_1}`;

    // 1. Real duplicate: 1 paid Tingee intent + 2 matching bank lines -> pairs intent with ONE bank line only, leaving the second unpaired.
    const dupPair = pairTingeeReceiptsWithBankLines(
      bookings,
      [{ intentId: INTENT_1, legalEntityId: ENTITY_A, bookingId: BOOKING_1, receivedAmount: '200000', receivedOn: '2026-12-19' }],
      [
        { id: LINE_1, legalEntityId: ENTITY_A, valueDate: '2026-12-19', amount: '200000', description: 'LDYDLABCD1234', reference: null, ambiguous: false },
        { id: LINE_2, legalEntityId: ENTITY_A, valueDate: '2026-12-19', amount: '200000', description: 'LDYDLABCD1234', reference: null, ambiguous: false },
      ],
    );
    expect(dupPair.pairedBankLineByIntentKey.get(intentKey)).toBe(LINE_1);
    expect(dupPair.pairedBankLineIdsByIntentKey.get(intentKey)).toEqual([LINE_1]);
    expect([...dupPair.pairedBankLineKeys]).toEqual([`${BOOKING_1}:${LINE_1}`]);

    // 2. Partial Tingee receipt (100k) + matching 100k bank settlement -> pairs cleanly so refund is 100k, not 200k.
    const partialPair = pairTingeeReceiptsWithBankLines(
      bookings,
      [{ intentId: INTENT_1, legalEntityId: ENTITY_A, bookingId: BOOKING_1, receivedAmount: '100000', receivedOn: '2026-12-19' }],
      [{ id: LINE_1, legalEntityId: ENTITY_A, valueDate: '2026-12-19', amount: '100000', description: 'LDYDLABCD1234', reference: null, ambiguous: false }],
    );
    expect(partialPair.pairedBankLineByIntentKey.get(intentKey)).toBe(LINE_1);

    // 3. Multi-partial Tingee transfers (50k + 50k) + 3 bank lines (50k + 50k + extra 50k) -> pairs 2 bank lines, leaves 3rd unpaired.
    const multiTransferPair = pairTingeeReceiptsWithBankLines(
      bookings,
      [
        {
          intentId: INTENT_1,
          legalEntityId: ENTITY_A,
          bookingId: BOOKING_1,
          receivedAmount: '100000',
          receivedOn: '2026-12-19',
          transfers: [
            { receivedAmount: '50000', receivedOn: '2026-12-19' },
            { receivedAmount: '50000', receivedOn: '2026-12-19' },
          ],
        },
      ],
      [
        { id: LINE_1, legalEntityId: ENTITY_A, valueDate: '2026-12-19', amount: '50000', description: 'LDYDLABCD1234', reference: null, ambiguous: false },
        { id: LINE_2, legalEntityId: ENTITY_A, valueDate: '2026-12-19', amount: '50000', description: 'LDYDLABCD1234', reference: null, ambiguous: false },
        { id: LINE_3, legalEntityId: ENTITY_A, valueDate: '2026-12-19', amount: '50000', description: 'LDYDLABCD1234', reference: null, ambiguous: false },
      ],
    );
    expect(multiTransferPair.pairedBankLineIdsByIntentKey.get(intentKey)).toEqual([LINE_1, LINE_2]);
    expect(multiTransferPair.pairedBankLineKeys.has(`${BOOKING_1}:${LINE_3}`)).toBe(false);

    // 4. Multi-partial Tingee transfers (50k + 50k) settled as one batched 100k bank line -> falls back to batched 1-to-1 pair.
    const batchedPair = pairTingeeReceiptsWithBankLines(
      bookings,
      [
        {
          intentId: INTENT_1,
          legalEntityId: ENTITY_A,
          bookingId: BOOKING_1,
          receivedAmount: '100000',
          receivedOn: '2026-12-19',
          transfers: [
            { receivedAmount: '50000', receivedOn: '2026-12-19' },
            { receivedAmount: '50000', receivedOn: '2026-12-19' },
          ],
        },
      ],
      [{ id: LINE_1, legalEntityId: ENTITY_A, valueDate: '2026-12-19', amount: '100000', description: 'LDYDLABCD1234', reference: null, ambiguous: false }],
    );
    expect(batchedPair.pairedBankLineIdsByIntentKey.get(intentKey)).toEqual([LINE_1]);

    // 5. Fallback without per-transfer webhooks: 100k partial intent + two 50k bank lines + extra 50k bank line -> subset-sum pairs 2 lines, leaves 3rd unpaired.
    const subsetPair = pairTingeeReceiptsWithBankLines(
      bookings,
      [{ intentId: INTENT_1, legalEntityId: ENTITY_A, bookingId: BOOKING_1, receivedAmount: '100000', receivedOn: '2026-12-19' }],
      [
        { id: LINE_1, legalEntityId: ENTITY_A, valueDate: '2026-12-19', amount: '50000', description: 'LDYDLABCD1234', reference: null, ambiguous: false },
        { id: LINE_2, legalEntityId: ENTITY_A, valueDate: '2026-12-19', amount: '50000', description: 'LDYDLABCD1234', reference: null, ambiguous: false },
        { id: LINE_3, legalEntityId: ENTITY_A, valueDate: '2026-12-19', amount: '50000', description: 'LDYDLABCD1234', reference: null, ambiguous: false },
      ],
    );
    expect(subsetPair.pairedBankLineIdsByIntentKey.get(intentKey)).toEqual([LINE_1, LINE_2]);
    expect(subsetPair.pairedBankLineKeys.has(`${BOOKING_1}:${LINE_3}`)).toBe(false);

    // 6. Weekend settlement (3 days later) pairs cleanly; 6 days later does NOT pair.
    const weekendPair = pairTingeeReceiptsWithBankLines(
      bookings,
      [{ intentId: INTENT_1, legalEntityId: ENTITY_A, bookingId: BOOKING_1, receivedAmount: '200000', receivedOn: '2026-12-19' }],
      [{ id: LINE_1, legalEntityId: ENTITY_A, valueDate: '2026-12-22', amount: '200000', description: 'LDYDLABCD1234', reference: null, ambiguous: false }],
    );
    expect(weekendPair.pairedBankLineByIntentKey.get(intentKey)).toBe(LINE_1);

    const tooLatePair = pairTingeeReceiptsWithBankLines(
      bookings,
      [{ intentId: INTENT_1, legalEntityId: ENTITY_A, bookingId: BOOKING_1, receivedAmount: '200000', receivedOn: '2026-12-19' }],
      [{ id: LINE_1, legalEntityId: ENTITY_A, valueDate: '2026-12-25', amount: '200000', description: 'LDYDLABCD1234', reference: null, ambiguous: false }],
    );
    expect(tooLatePair.pairedBankLineByIntentKey.size).toBe(0);
  });
});
