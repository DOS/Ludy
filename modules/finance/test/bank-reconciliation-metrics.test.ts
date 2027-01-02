// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  computeReconciliationMetrics,
  costPerLine,
  hasStructuredReference,
  overrodeSuggestion,
  settledClean,
  type ReconciliationLine,
} from '../src/domain/bank-reconciliation-metrics.ts';

const line = (over: Partial<ReconciliationLine>): ReconciliationLine => ({
  state: 'open',
  inflow: true,
  memoHasReference: true,
  group: null,
  match: null,
  secondsToSettle: null,
  overridden: false,
  reversed: false,
  rejected: false,
  ...over,
});
const invoice = { series: 'C26T', number: '12' };
const settled = (over: Partial<ReconciliationLine>) => line({ state: 'reconciled', secondsToSettle: 60, ...over });

describe('hasStructuredReference', () => {
  it.each(['CK HD 0000123', 'thanh toán hóa đơn số 45', 'hoa don 1C26TAA-77', 'C26TAA0000123 TT', 'INV-2026-001', 'SOHD 12', 'LDY C26TAA 12', 'MST 0100109106 tra tien', '0100109106-001'])('finds one in "%s"', (memo) => {
    expect(hasStructuredReference(memo)).toBe(true);
  });

  // A phone or account number is neither an invoice number nor a tax code, and "HD" inside a word is not a word for invoice.
  it.each(['', 'chuyen tien', 'sdt 0912345678 chuyen tien', 'HD 0987654321', 'hdong 5', 'phi SMS 11000', 'STK 19001234567890'])('finds none in "%s"', (memo) => {
    expect(hasStructuredReference(memo)).toBe(false);
  });
});

describe('overrodeSuggestion', () => {
  const rematch = { partyId: 'a', reason: 'invoice' as const, invoice };
  it('counts another party chosen by hand, and not the same one', () => {
    expect(overrodeSuggestion({ kind: 'manual' }, 'b', rematch)).toBe(true);
    expect(overrodeSuggestion({ kind: 'manual' }, 'a', rematch)).toBe(false);
  });
  it('counts another invoice of the suggested party', () => {
    expect(overrodeSuggestion({ kind: 'suggested', reason: 'invoice', invoice: { series: 'C26T', number: '13' } }, 'a', rematch)).toBe(true);
    expect(overrodeSuggestion({ kind: 'suggested', reason: 'invoice', invoice }, 'a', rematch)).toBe(false);
  });
  it('leaves out what the choice itself may have taught, a voucher with no party and one with no record', () => {
    expect(overrodeSuggestion({ kind: 'manual' }, 'b', { partyId: 'a', reason: 'learned' })).toBe(false);
    expect(overrodeSuggestion({ kind: 'manual' }, 'b', { partyId: 'a', reason: 'account' })).toBe(false);
    expect(overrodeSuggestion({ kind: 'manual' }, null, rematch)).toBe(false);
    expect(overrodeSuggestion(null, 'b', rematch)).toBe(false);
    expect(overrodeSuggestion({ kind: 'manual' }, 'b', null)).toBe(false);
  });
});

describe('computeReconciliationMetrics', () => {
  it('answers nulls, never a misleading 0%, when there is nothing to count', () => {
    expect(computeReconciliationMetrics([])).toMatchObject({
      totalLines: 0,
      autoMatchRatePct: null,
      falseMatchRatePct: null,
      medianExceptionSeconds: null,
      zeroAiMatchRatePct: null,
      memo: { missingReferencePct: null, guidance: null },
    });
  });

  it('counts clean lines over open and reconciled ones, leaving a proposed line out', () => {
    const m = computeReconciliationMetrics([
      line({ group: 'clean' }),
      line({ group: 'weak' }),
      line({ group: 'none' }),
      line({ state: 'proposed' }),
      settled({ match: { kind: 'suggested', reason: 'invoice', invoice } }),
      settled({ match: { kind: 'manual' } }),
    ]);
    expect(m).toMatchObject({ totalLines: 6, openCount: 3, proposedCount: 1, reconciledCount: 2, cleanCount: 2, autoMatchRatePct: 40, lookCount: 1, noCandidateCount: 1, zeroAiMatchedCount: 1, zeroAiMatchRatePct: 50 });
    expect(m.look).toEqual({ several: 0, weak: 1, no_invoice: 0, duplicate: 0 });
  });

  it('takes the median over the exceptions only, and never a negative time', () => {
    const exception = (secondsToSettle: number) => settled({ match: { kind: 'manual' }, secondsToSettle });
    const clean = settled({ match: { kind: 'suggested', reason: 'tax_code', invoice }, secondsToSettle: 1 });
    expect(computeReconciliationMetrics([clean, exception(100), exception(301), exception(-5)])).toMatchObject({ exceptionsHandledCount: 3, medianExceptionSeconds: 100 });
    expect(computeReconciliationMetrics([exception(100), exception(301)]).medianExceptionSeconds).toBe(201);
  });

  it('counts a line once in the false-match rate, under what was done last', () => {
    const m = computeReconciliationMetrics([
      settled({ match: { kind: 'suggested', reason: 'name' } }),
      settled({ match: { kind: 'manual' }, overridden: true, reversed: true, rejected: true }),
      line({ group: 'weak', reversed: true, rejected: true }),
      line({ group: 'weak', rejected: true }),
      // A person's own choice with no suggestion refused says nothing of the matcher.
      settled({ match: { kind: 'manual' } }),
    ]);
    expect(m).toMatchObject({ suggestionDecidedCount: 4, overriddenCount: 1, reversedCount: 1, rejectedCount: 1, falseMatchRatePct: 75 });
  });

  it('counts a suggestion taken after a rejection as taken, and leaves out one a refusal of which cannot be seen', () => {
    const m = computeReconciliationMetrics([
      settled({ match: { kind: 'suggested', reason: 'name' }, rejected: true, reversed: true }),
      settled({ match: { kind: 'suggested', reason: 'learned' } }),
      settled({ match: { kind: 'suggested', reason: 'account' } }),
    ]);
    expect(m).toMatchObject({ suggestionDecidedCount: 1, rejectedCount: 0, reversedCount: 0, falseMatchRatePct: 0, zeroAiMatchedCount: 3 });
  });

  it('leaves a line another flow settled out of the exception time', () => {
    expect(computeReconciliationMetrics([settled({ secondsToSettle: null })])).toMatchObject({ reconciledCount: 1, exceptionsHandledCount: 0, medianExceptionSeconds: null });
  });

  it('points at the memo when half of the exceptions have no reference, else at the largest group', () => {
    const guidance = (...lines: ReconciliationLine[]) => computeReconciliationMetrics(lines).memo.guidance;
    expect(guidance(line({ group: 'several', memoHasReference: false }), line({ group: 'several' }))).toBe('add_reference');
    expect(guidance(line({ group: 'several' }), line({ group: 'several' }), line({ group: 'weak' }))).toBe('name_one_party');
    expect(guidance(line({ group: 'no_invoice' }))).toBe('record_invoice');
    expect(guidance(line({ group: 'duplicate' }))).toBe('check_duplicate');
    expect(guidance(line({ group: 'none' }))).toBe('add_party');
    // Nobody can be asked to write a better memo for a bank fee or the org's own payment.
    expect(guidance(line({ group: 'none', inflow: false, memoHasReference: false }))).toBe('book_outgoing');
    expect(guidance(line({ group: 'weak', inflow: false, memoHasReference: false }))).toBe('record_invoice');
    // A clean line with no reference is no exception.
    expect(guidance(line({ group: 'clean', memoHasReference: false }))).toBeNull();
  });
});

describe('settledClean and costPerLine', () => {
  it('needs the suggestion, a reason the memo names, and its invoice', () => {
    expect(settledClean({ kind: 'suggested', reason: 'tax_code', invoice })).toBe(true);
    expect(settledClean({ kind: 'suggested', reason: 'tax_code' })).toBe(false);
    expect(settledClean({ kind: 'suggested', reason: 'name', invoice })).toBe(false);
    expect(settledClean({ kind: 'manual' })).toBe(false);
    expect(settledClean(null)).toBe(false);
  });
  it('divides in exact decimals', () => {
    expect(costPerLine('0.3', 3)).toBe('0.1');
    expect(costPerLine('1', 3)).toBe('0.333333');
    expect(costPerLine('1', 0)).toBeNull();
  });
});
