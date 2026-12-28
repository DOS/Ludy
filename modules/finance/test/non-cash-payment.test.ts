import { describe, expect, it } from 'vitest';
import {
  NON_CASH_THRESHOLDS,
  evaluateNonCashChecksWithDeferred,
  findPaymentChecks,
  hasValidDeferredPaymentContract,
  needsPaymentCheck,
  nonCashThreshold,
  paymentMethodKind,
} from '../src/domain/non-cash-payment.ts';

describe('non-cash payment threshold (#917)', () => {
  it('is 20 million VND up to 2025-06-30 and 5 million from 2025-07-01', () => {
    expect(nonCashThreshold('2025-06-30').amount).toBe('20000000');
    expect(nonCashThreshold('2025-07-01').amount).toBe('5000000');
    expect(nonCashThreshold('2019-01-01').amount).toBe('20000000');
    expect(nonCashThreshold('2026-10-21').amount).toBe('5000000');
  });

  it('keeps its rules as dated data, newest first, ending with an open-ended rule', () => {
    const dates = NON_CASH_THRESHOLDS.map((r) => r.from).filter((d): d is string => d !== null);
    expect(dates).toEqual([...dates].sort().reverse());
    expect(NON_CASH_THRESHOLDS.at(-1)?.from).toBeNull();
    // A newer rule added on top wins from its date.
    const rules = [{ from: '2027-01-01', amount: '10000000', source: 'test' }, ...NON_CASH_THRESHOLDS];
    expect(nonCashThreshold('2026-12-31', rules).amount).toBe('5000000');
    expect(nonCashThreshold('2027-01-01', rules).amount).toBe('10000000');
  });

  it('flags an invoice at or above the threshold of its date, VAT included, unless it says it was paid by bank', () => {
    expect(needsPaymentCheck({ issueDate: '2025-07-01', total: '5000000', paymentMethod: 'TM' })).toBe(true);
    expect(needsPaymentCheck({ issueDate: '2025-07-01', total: '4999999.99', paymentMethod: 'TM' })).toBe(false);
    expect(needsPaymentCheck({ issueDate: '2025-06-30', total: '19999999', paymentMethod: 'TM' })).toBe(false);
    expect(needsPaymentCheck({ issueDate: '2025-06-30', total: '20000000', paymentMethod: null })).toBe(true);
    expect(needsPaymentCheck({ issueDate: '2026-09-15', total: '8000000', paymentMethod: 'CK' })).toBe(false);
    expect(needsPaymentCheck({ issueDate: '2026-09-15', total: '8000000', paymentMethod: 'TM/CK' })).toBe(true);
  });
});

describe('payment method of an invoice (HTTToan)', () => {
  it('reads bank only when every way named is non-cash', () => {
    for (const m of ['CK', 'Chuyển khoản', 'chuyen khoan', 'Thẻ', 'CK / Thẻ']) expect(paymentMethodKind(m), m).toBe('bank');
  });
  it('reads cash only when every way named is cash', () => {
    for (const m of ['TM', 'Tiền mặt', ' tm ']) expect(paymentMethodKind(m), m).toBe('cash');
  });
  it('leaves the rest unknown: empty, both, offsetting or anything else', () => {
    for (const m of [null, '', ' ', 'TM/CK', 'Tiền mặt hoặc chuyển khoản', 'TM,CK', 'Đối trừ công nợ', 'Khác']) expect(paymentMethodKind(m), String(m)).toBe('unknown');
  });
});

describe('findPaymentChecks: same-day multi-invoice aggregation (#6646)', () => {
  const SELLER_A = '010000000001';
  const SELLER_B = '010000000002';

  it('flags two 3M cash invoices from the same seller on the same day with same_day_total', () => {
    const flagged = findPaymentChecks([
      { id: 'inv-1', issueDate: '2026-05-10', total: '3000000', paymentMethod: 'TM', sellerTaxCode: SELLER_A },
      { id: 'inv-2', issueDate: '2026-05-10', total: '3000000', paymentMethod: 'TM', sellerTaxCode: SELLER_A },
    ]);
    expect(flagged).toEqual(
      new Map([
        ['inv-1', 'same_day_total'],
        ['inv-2', 'same_day_total'],
      ]),
    );
  });

  it('does not flag when invoices on the same day are from different sellers', () => {
    const flagged = findPaymentChecks([
      { id: 'inv-1', issueDate: '2026-05-10', total: '3000000', paymentMethod: 'TM', sellerTaxCode: SELLER_A },
      { id: 'inv-2', issueDate: '2026-05-10', total: '3000000', paymentMethod: 'TM', sellerTaxCode: SELLER_B },
    ]);
    expect(flagged.size).toBe(0);
  });

  it('does not flag when invoices from the same seller are on different days', () => {
    const flagged = findPaymentChecks([
      { id: 'inv-1', issueDate: '2026-05-10', total: '3000000', paymentMethod: 'TM', sellerTaxCode: SELLER_A },
      { id: 'inv-2', issueDate: '2026-05-11', total: '3000000', paymentMethod: 'TM', sellerTaxCode: SELLER_A },
    ]);
    expect(flagged.size).toBe(0);
  });

  it('does not flag when all invoices in a same-day group are paid by bank', () => {
    const flagged = findPaymentChecks([
      { id: 'inv-1', issueDate: '2026-05-10', total: '3000000', paymentMethod: 'CK', sellerTaxCode: SELLER_A },
      { id: 'inv-2', issueDate: '2026-05-10', total: '3000000', paymentMethod: 'Chuyển khoản', sellerTaxCode: SELLER_A },
    ]);
    expect(flagged.size).toBe(0);
  });

  it('flags only the non-bank invoice when mixed bank and cash invoices total >= threshold', () => {
    const flagged = findPaymentChecks([
      { id: 'inv-bank', issueDate: '2026-05-10', total: '3000000', paymentMethod: 'CK', sellerTaxCode: SELLER_A },
      { id: 'inv-cash', issueDate: '2026-05-10', total: '2000000', paymentMethod: 'TM', sellerTaxCode: SELLER_A },
    ]);
    expect(flagged).toEqual(new Map([['inv-cash', 'same_day_total']]));
  });

  it('applies the 20M threshold before 2025-07-01 and uses decimal precision', () => {
    const below = findPaymentChecks([
      { id: 'inv-1', issueDate: '2025-06-30', total: '10000000', paymentMethod: 'TM', sellerTaxCode: SELLER_A },
      { id: 'inv-2', issueDate: '2025-06-30', total: '9999999.99', paymentMethod: 'TM', sellerTaxCode: SELLER_A },
    ]);
    expect(below.size).toBe(0);

    const atThreshold = findPaymentChecks([
      { id: 'inv-1', issueDate: '2025-06-30', total: '10000000', paymentMethod: 'TM', sellerTaxCode: SELLER_A },
      { id: 'inv-2', issueDate: '2025-06-30', total: '10000000', paymentMethod: null, sellerTaxCode: SELLER_A },
    ]);
    expect(atThreshold).toEqual(
      new Map([
        ['inv-1', 'same_day_total'],
        ['inv-2', 'same_day_total'],
      ]),
    );
  });

  it('skips missing or blank seller tax codes from grouping while still evaluating single-invoice checks', () => {
    const flagged = findPaymentChecks([
      { id: 'no-mst-1', issueDate: '2026-05-10', total: '3000000', paymentMethod: 'TM', sellerTaxCode: null },
      { id: 'no-mst-2', issueDate: '2026-05-10', total: '3000000', paymentMethod: 'TM', sellerTaxCode: '   ' },
      { id: 'no-mst-big', issueDate: '2026-05-10', total: '5000000', paymentMethod: 'TM', sellerTaxCode: null },
    ]);
    expect(flagged).toEqual(new Map([['no-mst-big', 'single']]));
  });

  it('preserves single reason when one invoice alone >= threshold and trims seller tax codes', () => {
    const flagged = findPaymentChecks([
      { id: 'inv-big', issueDate: '2026-05-10', total: '6000000', paymentMethod: 'TM', sellerTaxCode: ` ${SELLER_A} ` },
      { id: 'inv-small', issueDate: '2026-05-10', total: '1000000', paymentMethod: 'TM/CK', sellerTaxCode: SELLER_A },
    ]);
    expect(flagged).toEqual(
      new Map([
        ['inv-big', 'single'],
        ['inv-small', 'same_day_total'],
      ]),
    );
  });

  it('groups same-day split purchases without MST by folded partyId (#8358)', () => {
    const flagged = findPaymentChecks([
      { id: 'no-mst-1', issueDate: '2026-05-10', total: '3000000', paymentMethod: 'TM', sellerTaxCode: null, partyId: 'PARTY-A' },
      { id: 'no-mst-2', issueDate: '2026-05-10', total: '3000000', paymentMethod: 'TM', sellerTaxCode: '   ', partyId: ' party-a ' },
      { id: 'other-party', issueDate: '2026-05-10', total: '3000000', paymentMethod: 'TM', sellerTaxCode: null, partyId: 'party-b' },
      { id: 'other-day', issueDate: '2026-05-11', total: '3000000', paymentMethod: 'TM', sellerTaxCode: null, partyId: 'party-a' },
    ]);
    expect(flagged).toEqual(
      new Map([
        ['no-mst-1', 'same_day_total'],
        ['no-mst-2', 'same_day_total'],
      ]),
    );
  });

  it('does not collide partyId fallback keys with tax-code keys and respects 20M pre-2025-07-01 threshold (#8358)', () => {
    const flagged = findPaymentChecks([
      { id: 'tax-key', issueDate: '2026-05-10', total: '3000000', paymentMethod: 'TM', sellerTaxCode: '0101234567', partyId: 'p1' },
      { id: 'party-key', issueDate: '2026-05-10', total: '3000000', paymentMethod: 'TM', sellerTaxCode: null, partyId: '0101234567' },
      { id: 'legacy-1', issueDate: '2025-06-30', total: '3000000', paymentMethod: 'TM', sellerTaxCode: null, partyId: 'legacy-p' },
      { id: 'legacy-2', issueDate: '2025-06-30', total: '3000000', paymentMethod: 'TM', sellerTaxCode: null, partyId: 'legacy-p' },
    ]);
    expect(flagged.size).toBe(0);
  });

  it('does not flag negative adjustment invoices in a same-day group while still netting them into the day total (#8358)', () => {
    const flagged = findPaymentChecks([
      { id: 'inv-bank', issueDate: '2026-05-10', total: '7000000', paymentMethod: 'CK', sellerTaxCode: null, partyId: 'party-adj' },
      { id: 'inv-credit', issueDate: '2026-05-10', total: '-1000000', paymentMethod: null, sellerTaxCode: null, partyId: 'party-adj' },
    ]);
    expect(flagged.size).toBe(0);
  });

  it('suppresses false non-cash flags deterministically for >=5M invoices with valid non-overdue deferred-payment contracts (#13400)', () => {
    const invValid = {
      id: 'inv-deferred-valid',
      issueDate: '2025-07-01',
      total: '8000000',
      paymentMethod: null,
      sellerTaxCode: SELLER_A,
      deferredContractRef: 'HD-2025-099',
      deferredDueDate: '2025-09-30',
    };
    const invOverdue = {
      ...invValid,
      id: 'inv-deferred-overdue',
      deferredDueDate: '2025-07-15',
    };
    const invNoRef = {
      ...invValid,
      id: 'inv-deferred-noref',
      deferredContractRef: '   ',
    };
    const invBackdatedDue = {
      ...invValid,
      id: 'inv-deferred-backdated',
      deferredDueDate: '2025-06-30',
    };

    expect(hasValidDeferredPaymentContract(invValid, '2025-09-30')).toBe(true);
    expect(hasValidDeferredPaymentContract(invValid, '2025-10-01')).toBe(false);
    // Missing/blank asOfDate fails closed (never suppresses indefinitely)
    expect(hasValidDeferredPaymentContract(invValid)).toBe(false);
    expect(hasValidDeferredPaymentContract(invValid, '   ')).toBe(false);
    // Cash-paid invoice (TM) is never rescued by a deferred contract
    expect(hasValidDeferredPaymentContract({ ...invValid, paymentMethod: 'TM' }, '2025-07-10')).toBe(false);
    expect(hasValidDeferredPaymentContract(invNoRef, '2025-07-10')).toBe(false);
    expect(hasValidDeferredPaymentContract(invBackdatedDue, '2025-07-01')).toBe(false);

    // Before due date (2025-07-20): valid contract suppressed, overdue/missing-ref/backdated still flagged
    const evaluated = evaluateNonCashChecksWithDeferred([invValid, invOverdue, invNoRef, invBackdatedDue], {
      asOfDate: '2025-07-20',
    });
    expect(evaluated.flagged.map((f) => f.id).sort()).toEqual([
      'inv-deferred-backdated',
      'inv-deferred-noref',
      'inv-deferred-overdue',
    ]);
    expect(evaluated.suppressedByDeferredContract).toEqual([
      {
        id: 'inv-deferred-valid',
        deferredContractRef: 'HD-2025-099',
        deferredDueDate: '2025-09-30',
        threshold: '5000000',
        ruleSource: 'Law on VAT 48/2024/QH15 Art. 14; Decree 181/2025/ND-CP Art. 26',
      },
    ]);

    // Same-day aggregation: deferred sibling is suppressed while unlinked sibling still flags same_day_total
    const sameDay = findPaymentChecks(
      [
        {
          id: 'sd-deferred',
          issueDate: '2026-03-10',
          total: '3000000',
          paymentMethod: null,
          sellerTaxCode: SELLER_A,
          deferredContractRef: 'PO-2026-01',
          deferredDueDate: '2026-04-10',
        },
        {
          id: 'sd-unlinked',
          issueDate: '2026-03-10',
          total: '3000000',
          paymentMethod: 'TM',
          sellerTaxCode: SELLER_A,
        },
      ],
      undefined,
      '2026-03-15',
    );
    expect(sameDay).toEqual(new Map([['sd-unlinked', 'same_day_total']]));
  });
});
