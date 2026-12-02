// SPDX-License-Identifier: AGPL-3.0-only
// Pure unit tests for eSign VietQR EMVCo TLV + CRC-16/CCITT-FALSE builder and VND decimal validation (#4723).
import { describe, expect, it } from 'vitest';
import { zSignDepositProfileUpsertInput } from '@ludy/kernel-contract';
import {
  buildVietQrEmvcoPayload,
  computeEmvcoCrc16,
  parseDepositAmountDecimal,
  trimDepositDecimalString,
} from '../src/deposit.ts';
import { resolveSealedContractValueFromFields } from '../src/obligations.ts';

describe('eSign VietQR deposit helpers (#4723)', () => {
  it('computes standard CRC-16/CCITT-FALSE check values', () => {
    expect(computeEmvcoCrc16('123456789')).toBe('29B1');
  });

  it('returns null when no verified NAPAS BIN is present (#2535 no fabricated BINs)', () => {
    expect(
      buildVietQrEmvcoPayload({
        bankCode: 'vcb',
        accountNumber: '0123456789',
        amount: '5000000',
        memoToken: 'CK-AB12CD',
      }),
    ).toBeNull();
  });

  it('builds a valid EMVCo NAPAS 247 (QRIBFTTA) payload with trailing CRC when verified 6-digit BIN is provided', () => {
    const payload = buildVietQrEmvcoPayload({
      bankCode: 'vcb',
      accountNumber: '0123456789',
      amount: '5000000',
      memoToken: 'CK-AB12CD',
      napasBin: '970436',
    });
    expect(payload).not.toBeNull();
    expect(payload!.startsWith('000201010212')).toBe(true);
    expect(payload).toContain('A000000727');
    expect(payload).toContain('QRIBFTTA');
    expect(payload).toContain('970436');
    expect(payload).toContain('0123456789');
    expect(payload).toContain('5303704');
    expect(payload).toContain('54075000000');
    expect(payload).toContain('5802VN');
    expect(payload).toContain('CK-AB12CD');
    const bodyWithoutCrc = payload!.slice(0, -4);
    const crc = payload!.slice(-4);
    expect(bodyWithoutCrc.endsWith('6304')).toBe(true);
    expect(computeEmvcoCrc16(bodyWithoutCrc)).toBe(crc);
  });

  it('rejects non-integer VND decimals, negatives, zeros, and non-numeric strings cleanly', () => {
    expect(trimDepositDecimalString('5000000.0000')).toBe('5000000');
    expect(parseDepositAmountDecimal('5000000')).toBe('5000000');
    expect(parseDepositAmountDecimal(' 5000000.00 ')).toBe('5000000');
    expect(() => parseDepositAmountDecimal('1000.5')).toThrow();
    expect(() => parseDepositAmountDecimal('1250000.25')).toThrow();
    expect(() => parseDepositAmountDecimal('0.5')).toThrow();
    expect(
      buildVietQrEmvcoPayload({
        bankCode: 'vcb',
        accountNumber: '0123456789',
        amount: '1000.5',
        memoToken: 'CK-AB12CD',
        napasBin: '970436',
      }),
    ).toBeNull();
    expect(() => parseDepositAmountDecimal('0')).toThrow();
    expect(() => parseDepositAmountDecimal('0.0000')).toThrow();
    expect(() => parseDepositAmountDecimal('-1000')).toThrow();
    expect(() => parseDepositAmountDecimal('5.12345')).toThrow();
    expect(() => parseDepositAmountDecimal('1e6')).toThrow();
  });

  it('accepts dot-suffixed Finance subaccount codes and rejects malformed codes', () => {
    const normalized = zSignDepositProfileUpsertInput.parse({
      bankCode: 'vcb',
      accountNumber: '0123456789',
      accountHolder: 'CONG TY TEST',
      financeBankAccount: ' 1121.vcb ',
    });
    expect(normalized.financeBankAccount).toBe('1121.VCB');

    const parent = zSignDepositProfileUpsertInput.parse({
      bankCode: 'vcb',
      accountNumber: '0123456789',
      accountHolder: 'CONG TY TEST',
      financeBankAccount: '1121',
    });
    expect(parent.financeBankAccount).toBe('1121');

    expect(() =>
      zSignDepositProfileUpsertInput.parse({
        bankCode: 'vcb',
        accountNumber: '0123456789',
        accountHolder: 'CONG TY TEST',
        financeBankAccount: '1121.',
      }),
    ).toThrow();

    expect(() =>
      zSignDepositProfileUpsertInput.parse({
        bankCode: 'vcb',
        accountNumber: '0123456789',
        accountHolder: 'CONG TY TEST',
        financeBankAccount: '12',
      }),
    ).toThrow();
  });
});

describe('resolveSealedContractValueFromFields (#5964)', () => {
  it('prefers the deposit formulaFieldKey and normalizes none currency cleanly to VND', () => {
    const resolved = resolveSealedContractValueFromFields(
      [
        {
          fieldKey: 'so_tien',
          fieldType: 'number',
          label: 'So tien',
          formulaCurrency: null,
          valueText: '10000000',
          filledAt: '2026-12-01T00:00:00Z',
        },
        {
          fieldKey: 'coc_tong',
          fieldType: 'formula',
          label: 'Tong coc',
          formulaCurrency: 'none',
          valueText: '11000000',
          filledAt: '2026-12-01T00:00:00Z',
        },
      ],
      'coc_tong',
    );
    expect(resolved).toEqual({ contractValue: '11000000', currency: 'VND' });
  });

  it('picks total-named formula fields and refuses guessing from unrelated quantity or unhinted numeric fields', () => {
    const resolved = resolveSealedContractValueFromFields(
      [
        {
          fieldKey: 'don_gia',
          fieldType: 'number',
          label: 'Don gia',
          formulaCurrency: null,
          valueText: '5000000',
          filledAt: '2026-12-01T00:00:00Z',
        },
        {
          fieldKey: 'tong_thanh_toan',
          fieldType: 'formula',
          label: 'Tong thanh toan',
          formulaCurrency: 'VND',
          valueText: '5500000',
          filledAt: '2026-12-01T00:00:00Z',
        },
        {
          fieldKey: 'an_di',
          fieldType: 'formula',
          label: 'An',
          formulaCurrency: 'VND',
          valueText: null,
          filledAt: null,
        },
      ],
      null,
    );
    expect(resolved).toEqual({ contractValue: '5500000', currency: 'VND' });

    const quantityOnly = resolveSealedContractValueFromFields(
      [
        {
          fieldKey: 'so_luong',
          fieldType: 'number',
          label: 'So luong',
          formulaCurrency: null,
          valueText: '12',
          filledAt: '2026-12-01T00:00:00Z',
        },
      ],
      null,
    );
    expect(quantityOnly).toBeNull();

    const spacedViLabel = resolveSealedContractValueFromFields(
      [
        {
          fieldKey: 'custom_1',
          fieldType: 'number',
          label: 'Giá trị hợp đồng',
          formulaCurrency: null,
          valueText: '25000000',
          filledAt: '2026-12-01T00:00:00Z',
        },
      ],
      null,
    );
    expect(spacedViLabel).toEqual({ contractValue: '25000000', currency: 'VND' });
  });
});
