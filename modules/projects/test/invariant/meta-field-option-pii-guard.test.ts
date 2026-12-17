// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security invariants for org meta field option key PII guard (#9523, Refs #9476).
// Ensures contact PII (phone numbers, emails, links) cannot be smuggled into immutable option keys
// that PDPL personal_data.erase does not redact, while clean keys and PDPL-erasable option labels stay allowed.
import { describe, expect, it } from 'vitest';
import { DomainError } from '@ludy/kernel-runtime';
import { keyHoldsContactPii, validateNormalizedMetaOptions } from '../../src/meta-fields.ts';

function captureValidationError(fn: () => unknown): DomainError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    return err as DomainError;
  }
  throw new Error('Expected validateNormalizedMetaOptions to throw DomainError');
}

describe('meta field option key PII guard invariants (#9523)', () => {
  it('rejects option keys containing contact PII with META_FIELD_VALUE_INVALID (422)', () => {
    const piiKeys = [
      'tel_0912345678',
      '  TEL_0912345678  ',
      'tel-0912345678',
      'hotline-19001234',
      'hotline19001234',
      'zalo0912345678',
      'sdt0912345678',
      'a0912345678',
      '0912345678x',
      'user_12345678',
      'user-12345678',
      '0912345678',
      '84912345678',
      '0912_345_678',
      '0912-345-678',
      'zalo-090-123-456',
      'alice@pdpl.test',
      'https://evil.example/path',
      'evil.example',
    ];

    for (const badKey of piiKeys) {
      expect(keyHoldsContactPii(badKey), badKey).toBe(true);
      const err = captureValidationError(() =>
        validateNormalizedMetaOptions([
          { key: 'nhap', label: 'Nháp', colorToken: 'neutral' },
          { key: badKey, label: 'Lựa chọn', colorToken: 'neutral' },
        ]),
      );
      expect(err).toMatchObject({ code: 'META_FIELD_VALUE_INVALID', status: 422 });
    }
  });

  it('allows clean option keys (including PDPL-erasable PII in labels) and enforces jsonb byte bounds', () => {
    const cleanOptions = validateNormalizedMetaOptions([
      { key: '  Da_Ky ', label: ' Đã ký ', colorToken: 'success' },
      { key: 'phase-2', label: 'Giai đoạn 2', colorToken: 'neutral' },
      { key: '2026-2027', label: 'Năm 2026-2027', colorToken: 'primary' },
      { key: '2026-01-15', label: 'Mốc 2026-01-15', colorToken: 'neutral' },
      // Clean option key with PII in label stays allowed so PDPL find/erase can redact labels.
      { key: 'alice', label: 'Phụ trách bởi alice@pdpl.test', colorToken: 'label-blue' },
    ]);
    expect(cleanOptions).toEqual([
      { key: 'da_ky', label: 'Đã ký', colorToken: 'success' },
      { key: 'phase-2', label: 'Giai đoạn 2', colorToken: 'neutral' },
      { key: '2026-2027', label: 'Năm 2026-2027', colorToken: 'primary' },
      { key: '2026-01-15', label: 'Mốc 2026-01-15', colorToken: 'neutral' },
      { key: 'alice', label: 'Phụ trách bởi alice@pdpl.test', colorToken: 'label-blue' },
    ]);

    const denseOptions = Array.from({ length: 30 }, (_, idx) => ({
      key: `opt_${String(idx).padStart(2, '0')}_${'k'.repeat(33)}`,
      label: 'ệ'.repeat(60),
      colorToken: 'label-orange' as const,
    }));
    const byteErr = captureValidationError(() => validateNormalizedMetaOptions(denseOptions));
    expect(byteErr).toMatchObject({ code: 'META_FIELD_VALUE_INVALID', status: 422 });
  });
});
