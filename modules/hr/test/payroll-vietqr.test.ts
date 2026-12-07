// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Stage 11E (S11-5, #7023): per-employee payroll VietQR memo, status branches,
// sorting, Decimal totals, and line folding helpers.
import { describe, expect, it } from 'vitest';
import { HR_PAYROLL_VIETQR_MAX_PEOPLE } from '@ludy/kernel-contract';
import { crc16Ccitt, VIETQR_MEMO_PATTERN } from '@ludy/l10n-vn';
import { foldPayrollRunNetLines, verifyApprovedNetTotal } from '../src/payroll-payout-lines.ts';
import { buildPayrollVietQrList, payrollVietQrMemo } from '../src/payroll-vietqr.ts';

describe('payrollVietQrMemo (#7023)', () => {
  it('formats LUONGMMYYYY matching VIETQR_MEMO_PATTERN with zero PII', () => {
    const memo = payrollVietQrMemo('2026-03');
    expect(memo).toBe('LUONG032026');
    expect(VIETQR_MEMO_PATTERN.test(memo)).toBe(true);
    expect(memo.length).toBeLessThanOrEqual(25);
  });
});

describe('buildPayrollVietQrList (#7023)', () => {
  it('builds valid EMVCo VietQR payloads, handles every fallback status, and sorts in Vietnamese locale', () => {
    const result = buildPayrollVietQrList({
      runId: '00000000-0000-7000-8000-000000000101',
      month: '2026-03',
      candidates: [
        {
          employeeId: '00000000-0000-7000-8000-000000000005',
          displayName: 'Vũ Thị Én',
          bankCode: 'VCB',
          erased: false,
          accountNumber: '12', // < 4 chars -> invalid_account_format
          amount: '8000000',
        },
        {
          employeeId: '00000000-0000-7000-8000-000000000004',
          displayName: 'Phạm Văn Dũng',
          bankCode: 'CAKE', // known bank, no verified NAPAS BIN
          erased: false,
          accountNumber: '0901234567',
          amount: '9500000',
        },
        {
          employeeId: '00000000-0000-7000-8000-000000000003',
          displayName: 'Lê Thị Cúc',
          bankCode: null,
          erased: false,
          accountNumber: '0123456789',
          amount: '7000000',
        },
        {
          employeeId: '00000000-0000-7000-8000-000000000002',
          displayName: 'Đỗ Văn Bình',
          bankCode: 'TCB',
          erased: true,
          accountNumber: null,
          amount: '6000000',
        },
        {
          employeeId: '00000000-0000-7000-8000-000000000001',
          displayName: 'Nguyễn Văn An',
          bankCode: 'VCB',
          erased: false,
          accountNumber: ' 1020 3040 50 ',
          amount: '15000000',
        },
      ],
    });

    expect(result.memo).toBe('LUONG032026');
    expect(result.total).toBe('45500000');
    expect(result.readyTotal).toBe('15000000');
    expect(result.readyCount).toBe(1);
    expect(result.skippedCount).toBe(4);

    // Sorted in Vietnamese locale: Đỗ Văn Bình, Lê Thị Cúc, Nguyễn Văn An, Phạm Văn Dũng, Vũ Thị Én
    expect(result.items.map((i) => i.displayName)).toEqual([
      'Đỗ Văn Bình',
      'Lê Thị Cúc',
      'Nguyễn Văn An',
      'Phạm Văn Dũng',
      'Vũ Thị Én',
    ]);

    const ready = result.items.find((i) => i.employeeId === '00000000-0000-7000-8000-000000000001')!;
    expect(ready.status).toBe('ready');
    expect(ready.bankCode).toBe('VCB');
    expect(ready.bankShortName).toBe('Vietcombank');
    expect(ready.napasBin).toBe('970436');
    expect(ready.accountNumber).toBe('1020304050');
    expect(ready.maskedAccount).toBe('******4050');
    expect(ready.qrPayload).toContain('A000000727');
    expect(ready.qrPayload).toContain('QRIBFTTA');
    expect(ready.qrPayload).toContain('LUONG032026');
    const payload = ready.qrPayload as string;
    expect(payload.slice(-4)).toBe(crc16Ccitt(payload.slice(0, -4)));

    const erased = result.items.find((i) => i.employeeId === '00000000-0000-7000-8000-000000000002')!;
    expect(erased.status).toBe('missing_account');
    expect(erased.accountNumber).toBeNull();
    expect(erased.maskedAccount).toBeNull();
    expect(erased.qrPayload).toBeNull();

    const missingBank = result.items.find((i) => i.employeeId === '00000000-0000-7000-8000-000000000003')!;
    expect(missingBank.status).toBe('missing_bank');
    expect(missingBank.accountNumber).toBe('0123456789');
    expect(missingBank.maskedAccount).toBe('******6789');
    expect(missingBank.qrPayload).toBeNull();

    const unsupportedBin = result.items.find((i) => i.employeeId === '00000000-0000-7000-8000-000000000004')!;
    expect(unsupportedBin.status).toBe('unsupported_bank_bin');
    expect(unsupportedBin.bankShortName).toBe('Cake by VPBank');
    expect(unsupportedBin.napasBin).toBeNull();
    expect(unsupportedBin.qrPayload).toBeNull();

    const invalidAcct = result.items.find((i) => i.employeeId === '00000000-0000-7000-8000-000000000005')!;
    expect(invalidAcct.status).toBe('invalid_account_format');
    expect(invalidAcct.napasBin).toBe('970436');
    expect(invalidAcct.qrPayload).toBeNull();
  });

  it('treats whitespace-only or control-only accounts as missing_account', () => {
    const result = buildPayrollVietQrList({
      runId: '00000000-0000-7000-8000-000000000102',
      month: '2026-04',
      candidates: [
        {
          employeeId: '00000000-0000-7000-8000-000000000010',
          displayName: 'Trần\tVăn  Nam\n',
          bankCode: 'ACB',
          erased: false,
          accountNumber: '  \t\n ',
          amount: '10000000',
        },
      ],
    });
    expect(result.items[0]?.displayName).toBe('Trần Văn Nam');
    expect(result.items[0]?.status).toBe('missing_account');
    expect(result.items[0]?.accountNumber).toBeNull();
    expect(result.items[0]?.qrPayload).toBeNull();
    expect(result.readyCount).toBe(0);
    expect(result.skippedCount).toBe(1);
    expect(result.readyTotal).toBe('0');
    expect(result.total).toBe('10000000');
  });

  it('keeps HR_PAYROLL_VIETQR_MAX_PEOPLE at 100', () => {
    expect(HR_PAYROLL_VIETQR_MAX_PEOPLE).toBe(100);
  });
});

describe('foldPayrollRunNetLines (#7023)', () => {
  it('folds regular and adjustment lines per employee and verifies approval net', () => {
    const { paid, runTotal } = foldPayrollRunNetLines([
      { employee_id: 'e1', net: '10000000', status: 'calculated' },
      { employee_id: 'e1', net: '500000', status: 'calculated' },
      { employee_id: 'e2', net: '0', status: 'calculated' },
    ]);
    expect(paid).toEqual([{ employee_id: 'e1', net: '10500000' }]);
    expect(runTotal.toFixed(0)).toBe('10500000');
    expect(() => verifyApprovedNetTotal(runTotal, { totals: { net: '10500000' } })).not.toThrow();
    expect(() => verifyApprovedNetTotal(runTotal, { totals: { net: '10500001' } })).toThrow(/HR_BANK_FILE_MISMATCH|khớp/);
  });

  it('rejects uncalculated, negative-net, and empty payouts', () => {
    expect(() => foldPayrollRunNetLines([{ employee_id: 'e1', net: null, status: 'refused' }])).toThrow();
    expect(() =>
      foldPayrollRunNetLines([
        { employee_id: 'e1', net: '1000000', status: 'calculated' },
        { employee_id: 'e1', net: '-2000000', status: 'calculated' },
      ]),
    ).toThrow();
    expect(() => foldPayrollRunNetLines([{ employee_id: 'e1', net: '0', status: 'calculated' }])).toThrow();
  });
});
