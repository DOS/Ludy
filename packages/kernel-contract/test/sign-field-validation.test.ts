// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for eSign Wave 33C / Slice 98 (#9616) per-field text validation masks and inline image field contract.
import { describe, expect, it } from 'vitest';
import {
  SIGN_FIELD_TYPES,
  isEffectiveTextValidation,
  isValidLinearEmail,
  isValidVnMst,
  validateSignTextFieldValue,
  zSignFieldItemInput,
  zSignFieldValidation,
  zSignTemplateFieldItemInput,
} from '../src/index.ts';

const UUID_A = '01950000-0000-7000-8000-000000000001';

function makeSyntheticMst(nineDigits: string): string {
  const weights = [31, 29, 23, 19, 17, 13, 7, 5, 3];
  let sum = 0;
  for (let i = 0; i < 9; i += 1) {
    sum += (nineDigits.charCodeAt(i) - 48) * weights[i]!;
  }
  const check = 10 - (sum % 11);
  return `${nineDigits}${check}`;
}

describe('sign-field-validation (#9616)', () => {
  it('validates schema bounds and rejects unknown keys (zero arbitrary regex)', () => {
    expect(
      zSignFieldValidation.safeParse({
        preset: 'vn_mst',
        minLength: 10,
        maxLength: 14,
        hint: 'Nhap ma so thue 10 so',
      }).success,
    ).toBe(true);

    expect(
      zSignFieldValidation.safeParse({
        preset: 'none',
        regex: '^(a+)+$',
      }).success,
    ).toBe(false);

    expect(
      zSignFieldValidation.safeParse({
        preset: 'digits_only',
        minLength: 10,
        maxLength: 5,
      }).success,
    ).toBe(false);

    expect(
      zSignFieldValidation.safeParse({
        preset: 'none',
        hint: 'x'.repeat(121),
      }).success,
    ).toBe(false);
  });

  it('validates Vietnam MST (10 and 10-3 digits with official weighted check digit)', () => {
    const validMstA = makeSyntheticMst('990000001');
    const validMstB = makeSyntheticMst('990000002');
    const badCheckDigit = (Number(validMstA[9]) + 1) % 10;
    const invalidMst = `${validMstA.slice(0, 9)}${badCheckDigit}`;

    expect(isValidVnMst(validMstA)).toBe(true);
    expect(isValidVnMst(validMstB)).toBe(true);
    expect(isValidVnMst(`${validMstA}-001`)).toBe(true);
    expect(isValidVnMst(invalidMst)).toBe(false);
    expect(isValidVnMst(`${invalidMst}-001`)).toBe(false);
    expect(isValidVnMst('990000001')).toBe(false);
    expect(isValidVnMst(`${validMstA}-01`)).toBe(false);

    expect(validateSignTextFieldValue(validMstA, { preset: 'vn_mst' })).toEqual({ ok: true });
    expect(validateSignTextFieldValue(invalidMst, { preset: 'vn_mst' }).ok).toBe(false);
  });

  it('validates vn_cccd, vn_phone, email, digits_only, alphanumeric_code, and length bounds', () => {
    expect(validateSignTextFieldValue('079095001234', { preset: 'vn_cccd' })).toEqual({ ok: true });
    expect(validateSignTextFieldValue('179095001234', { preset: 'vn_cccd' }).ok).toBe(false);
    expect(validateSignTextFieldValue('07909500123', { preset: 'vn_cccd' }).ok).toBe(false);

    expect(validateSignTextFieldValue('0912345678', { preset: 'vn_phone' })).toEqual({ ok: true });
    expect(validateSignTextFieldValue('+84912345678', { preset: 'vn_phone' })).toEqual({ ok: true });
    expect(validateSignTextFieldValue('0112345678', { preset: 'vn_phone' }).ok).toBe(false);
    expect(validateSignTextFieldValue('091234567', { preset: 'vn_phone' }).ok).toBe(false);

    expect(isValidLinearEmail('ketoan@example.com')).toBe(true);
    expect(isValidLinearEmail('bad..dot@example.com')).toBe(false);
    expect(isValidLinearEmail('missing-tld@localhost')).toBe(false);
    expect(isValidLinearEmail(`${'a'.repeat(250)}@b.co`)).toBe(false);

    expect(validateSignTextFieldValue('20261217', { preset: 'digits_only' })).toEqual({ ok: true });
    expect(validateSignTextFieldValue('2026-12', { preset: 'digits_only' }).ok).toBe(false);

    expect(validateSignTextFieldValue('HD-2026_01', { preset: 'alphanumeric_code' })).toEqual({ ok: true });
    expect(validateSignTextFieldValue('HD 2026!', { preset: 'alphanumeric_code' }).ok).toBe(false);

    const minFail = validateSignTextFieldValue('ab', { preset: 'none', minLength: 3, maxLength: 10 });
    expect(minFail.ok).toBe(false);
    if (!minFail.ok) expect(minFail.code).toBe('min_length');

    const maxFail = validateSignTextFieldValue('abcdefghijk', { preset: 'none', minLength: 3, maxLength: 10 });
    expect(maxFail.ok).toBe(false);
    if (!maxFail.ok) expect(maxFail.code).toBe('max_length');

    // Empty / whitespace-only is deferred to required check.
    expect(validateSignTextFieldValue('   ', { preset: 'vn_mst', minLength: 10 })).toEqual({ ok: true });
    expect(isEffectiveTextValidation({ preset: 'none' })).toBe(false);
    expect(isEffectiveTextValidation({ preset: 'vn_mst' })).toBe(true);
  });

  it('includes image in SIGN_FIELD_TYPES and restricts validation to text fields', () => {
    expect(SIGN_FIELD_TYPES).toContain('image');
    expect(SIGN_FIELD_TYPES).toHaveLength(13);

    const baseField = {
      signerId: UUID_A,
      pageNumber: 1,
      xNorm: 0.1,
      yNorm: 0.1,
      wNorm: 0.2,
      hNorm: 0.1,
      required: true,
      proposedByAi: false,
    };

    expect(
      zSignFieldItemInput.safeParse({
        ...baseField,
        fieldType: 'text',
        validation: { preset: 'vn_cccd' },
      }).success,
    ).toBe(true);

    expect(
      zSignFieldItemInput.safeParse({
        ...baseField,
        fieldType: 'image',
      }).success,
    ).toBe(true);

    expect(
      zSignFieldItemInput.safeParse({
        ...baseField,
        fieldType: 'image',
        validation: { preset: 'vn_cccd' },
      }).success,
    ).toBe(false);

    expect(
      zSignTemplateFieldItemInput.safeParse({
        templateRoleId: UUID_A,
        fieldType: 'image',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.1,
        wNorm: 0.2,
        hNorm: 0.1,
        required: true,
      }).success,
    ).toBe(true);

    expect(
      zSignTemplateFieldItemInput.safeParse({
        templateRoleId: UUID_A,
        fieldType: 'number',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.1,
        wNorm: 0.2,
        hNorm: 0.1,
        required: true,
        validation: { preset: 'digits_only' },
      }).success,
    ).toBe(false);
  });
});
