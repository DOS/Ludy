// SPDX-License-Identifier: AGPL-3.0-only
// Supplier cash payment non-cash threshold warning (#6644): warns on a cash payment voucher to a supplier or touching
// 331/15x/6xx at or above the dated statutory threshold (5,000,000 VND from 2025-07-01, 20,000,000 VND before).
import { describe, expect, it } from 'vitest';
import { zCheck } from '@ludy/kernel-contract';
import { isSupplierCashAccount, supplierCashCheck } from '../src/domain/anomaly.ts';

describe('isSupplierCashAccount (#6644)', () => {
  it('matches supplier payable (331*), inventory (15*) and expense (6*) accounts only', () => {
    for (const code of ['331', '3311', '152', '156', '1561', '632', '6422', ' 331 ']) {
      expect(isSupplierCashAccount(code), code).toBe(true);
    }
    for (const code of ['1111', '1121', '131', '141', '244', '334', '3383', '511', '']) {
      expect(isSupplierCashAccount(code), code).toBe(false);
    }
  });
});

describe('supplierCashCheck (#6644)', () => {
  it('applies the 5,000,000 VND threshold from 2025-07-01 and 20,000,000 VND before', () => {
    expect(supplierCashCheck({ type: 'cash_payment', date: '2025-06-30', amount: '19999999', isSupplier: true, lines: [{ account: '331' }] })).toBeNull();
    expect(supplierCashCheck({ type: 'cash_payment', date: '2025-06-30', amount: '19999999.99', isSupplier: true, lines: [{ account: '331' }] })).toBeNull();
    const before = supplierCashCheck({ type: 'cash_payment', date: '2025-06-30', amount: '20000000', isSupplier: true, lines: [{ account: '331' }] });
    expect(before).toMatchObject({ id: 'anomaly_cash', status: 'warn', code: 'anomaly_cash.supplier_limit', params: { threshold: '20000000' } });
    expect(before?.message).toContain('20.000.000');

    expect(supplierCashCheck({ type: 'cash_payment', date: '2025-07-01', amount: '4999999', isSupplier: true, lines: [{ account: '331' }] })).toBeNull();
    expect(supplierCashCheck({ type: 'cash_payment', date: '2025-07-01', amount: '4999999.99', isSupplier: true, lines: [{ account: '331' }] })).toBeNull();
    const onDate = supplierCashCheck({ type: 'cash_payment', date: '2025-07-01', amount: '5000000', isSupplier: true, lines: [{ account: '331' }] });
    expect(onDate).toMatchObject({ id: 'anomaly_cash', status: 'warn', code: 'anomaly_cash.supplier_limit', params: { threshold: '5000000' } });
    expect(onDate?.message).toContain('5.000.000');
    expect(supplierCashCheck({ type: 'cash_payment', date: '2026-09-20', amount: '5000000.01', isSupplier: true, lines: [{ account: '331' }] })).toMatchObject({
      code: 'anomaly_cash.supplier_limit',
      params: { threshold: '5000000' },
    });
  });

  it('triggers for a supplier party or any 331/15x/6xx line, and ignores unrelated accounts when not a supplier', () => {
    expect(supplierCashCheck({ type: 'cash_payment', date: '2026-09-20', amount: '5000000', isSupplier: true, lines: [{ account: '141' }] })).toMatchObject({
      code: 'anomaly_cash.supplier_limit',
    });
    expect(supplierCashCheck({ type: 'cash_payment', date: '2026-09-20', amount: '5000000', isSupplier: false, lines: [{ account: '141' }, { account: '156' }] })).toMatchObject({
      code: 'anomaly_cash.supplier_limit',
    });
    expect(supplierCashCheck({ type: 'cash_payment', date: '2026-09-20', amount: '5000000', isSupplier: false, lines: [{ account: '6422' }] })).toMatchObject({
      code: 'anomaly_cash.supplier_limit',
    });
    expect(supplierCashCheck({ type: 'cash_payment', date: '2026-09-20', amount: '5000000', isSupplier: false, lines: [{ account: '3311' }] })).toMatchObject({
      code: 'anomaly_cash.supplier_limit',
    });
    expect(supplierCashCheck({ type: 'cash_payment', date: '2026-09-20', amount: '5000000', isSupplier: false, lines: [{ account: '141' }] })).toBeNull();
    expect(supplierCashCheck({ type: 'cash_payment', date: '2026-09-20', amount: '5000000', isSupplier: false, lines: [{ account: '334' }] })).toBeNull();
  });

  it('triggers only for cash_payment vouchers and ignores invalid or non-positive amounts', () => {
    for (const type of ['bank_debit', 'cash_receipt', 'bank_credit'] as const) {
      expect(supplierCashCheck({ type, date: '2026-09-20', amount: '50000000', isSupplier: true, lines: [{ account: '331' }] }), type).toBeNull();
    }
    for (const amount of [null, '', '0', '-5000000', 'not-a-number']) {
      expect(supplierCashCheck({ type: 'cash_payment', date: '2026-09-20', amount, isSupplier: true, lines: [{ account: '331' }] }), String(amount)).toBeNull();
    }
  });

  it('fits the stored check schema, stays in the anomaly family, and carries clear Vietnamese guidance', () => {
    const check = supplierCashCheck({ type: 'cash_payment', date: '2026-09-20', amount: '5000000.00', isSupplier: false, lines: [{ account: '331' }] });
    expect(check).not.toBeNull();
    expect(zCheck.safeParse(check).success).toBe(true);
    expect(check?.id.startsWith('anomaly')).toBe(true);
    expect(check?.status).toBe('warn');
    expect(check?.message).not.toMatch(/[—–]/);
    expect(check?.message).toContain('thuế GTGT đầu vào');
    expect(check?.message).toContain('chuyển khoản');
  });
});
