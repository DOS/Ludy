// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';

export const SIGN_TEXT_VALIDATION_PRESETS = [
  'none',
  'vn_mst',
  'vn_cccd',
  'vn_phone',
  'email',
  'digits_only',
  'alphanumeric_code',
] as const;

export type SignTextValidationPreset = (typeof SIGN_TEXT_VALIDATION_PRESETS)[number];

export const SIGN_TEXT_VALIDATION_MIN_LENGTH_MAX = 500;
export const SIGN_TEXT_VALIDATION_MAX_LENGTH_MAX = 500;
export const SIGN_TEXT_VALIDATION_HINT_MAX = 120;

export interface SignFieldValidation {
  preset: SignTextValidationPreset;
  minLength?: number | null | undefined;
  maxLength?: number | null | undefined;
  hint?: string | null | undefined;
}

export const zSignFieldValidation: z.ZodType<SignFieldValidation, SignFieldValidation> = z
  .strictObject({
    preset: z.enum(SIGN_TEXT_VALIDATION_PRESETS),
    minLength: z.number().int().min(0).max(SIGN_TEXT_VALIDATION_MIN_LENGTH_MAX).nullable().optional(),
    maxLength: z.number().int().min(1).max(SIGN_TEXT_VALIDATION_MAX_LENGTH_MAX).nullable().optional(),
    hint: z.string().trim().max(SIGN_TEXT_VALIDATION_HINT_MAX).nullable().optional(),
  })
  .superRefine((val, ctx) => {
    if (
      val.minLength !== undefined &&
      val.minLength !== null &&
      val.maxLength !== undefined &&
      val.maxLength !== null &&
      val.minLength > val.maxLength
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['maxLength'],
        message: 'maxLength must be greater than or equal to minLength',
      });
    }
  });

export type SignTextValidationErrorCode =
  | 'vn_mst'
  | 'vn_cccd'
  | 'vn_phone'
  | 'email'
  | 'digits_only'
  | 'alphanumeric_code'
  | 'min_length'
  | 'max_length';

export type SignTextValidationResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: SignTextValidationErrorCode;
      readonly message: string;
      readonly minLength?: number;
      readonly maxLength?: number;
    };

const VN_MST_WEIGHTS = [31, 29, 23, 19, 17, 13, 7, 5, 3] as const;
const VN_MST_RE = /^\d{10}(?:-\d{3})?$/;
const VN_CCCD_RE = /^0\d{11}$/;
const VN_PHONE_RE = /^(0[235789]\d{8}|\+84[235789]\d{8})$/;
const DIGITS_ONLY_RE = /^\d+$/;
const ALPHANUMERIC_CODE_RE = /^[A-Za-z0-9_-]+$/;
const EMAIL_LOCAL_CHAR_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
const EMAIL_DOMAIN_LABEL_CHARS_RE = /^[A-Za-z0-9-]+$/;
const EMAIL_TLD_RE = /^[A-Za-z]{2,63}$/;

export function isValidVnMst(value: string): boolean {
  if (!VN_MST_RE.test(value)) return false;
  let sum = 0;
  for (let i = 0; i < 9; i += 1) {
    sum += (value.charCodeAt(i) - 48) * (VN_MST_WEIGHTS[i] ?? 0);
  }
  const expectedCheck = 10 - (sum % 11);
  const actualCheck = value.charCodeAt(9) - 48;
  return expectedCheck === actualCheck;
}

export function isValidLinearEmail(value: string): boolean {
  if (value.length < 5 || value.length > 254) return false;
  const atIndex = value.indexOf('@');
  if (atIndex <= 0 || atIndex !== value.lastIndexOf('@') || atIndex === value.length - 1) {
    return false;
  }
  const local = value.slice(0, atIndex);
  const domain = value.slice(atIndex + 1);
  if (local.length === 0 || local.length > 64 || domain.length < 3 || domain.length > 253) {
    return false;
  }
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) {
    return false;
  }
  if (!EMAIL_LOCAL_CHAR_RE.test(local)) {
    return false;
  }
  if (domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) {
    return false;
  }
  const labels = domain.split('.');
  if (labels.length < 2) return false;
  for (let i = 0; i < labels.length; i += 1) {
    const label = labels[i] ?? '';
    if (label.length === 0 || label.length > 63) return false;
    if (label.startsWith('-') || label.endsWith('-')) return false;
    if (!EMAIL_DOMAIN_LABEL_CHARS_RE.test(label)) return false;
  }
  const tld = labels[labels.length - 1] ?? '';
  return EMAIL_TLD_RE.test(tld);
}

export function validateSignTextFieldValue(
  rawValue: string,
  validation: SignFieldValidation | null | undefined,
): SignTextValidationResult {
  if (!validation) return { ok: true };
  const value = rawValue.trim();
  if (value.length === 0) return { ok: true };

  if (validation.minLength !== undefined && validation.minLength !== null && value.length < validation.minLength) {
    return {
      ok: false,
      code: 'min_length',
      minLength: validation.minLength,
      message: `Must be at least ${validation.minLength} characters`,
    };
  }
  if (validation.maxLength !== undefined && validation.maxLength !== null && value.length > validation.maxLength) {
    return {
      ok: false,
      code: 'max_length',
      maxLength: validation.maxLength,
      message: `Must be at most ${validation.maxLength} characters`,
    };
  }

  switch (validation.preset) {
    case 'none':
      return { ok: true };
    case 'vn_mst':
      return isValidVnMst(value)
        ? { ok: true }
        : { ok: false, code: 'vn_mst', message: 'Must be a valid Vietnam Tax ID (10 or 10-3 digits)' };
    case 'vn_cccd':
      return VN_CCCD_RE.test(value)
        ? { ok: true }
        : { ok: false, code: 'vn_cccd', message: 'Must be a valid 12-digit Vietnam CCCD starting with 0' };
    case 'vn_phone':
      return VN_PHONE_RE.test(value)
        ? { ok: true }
        : { ok: false, code: 'vn_phone', message: 'Must be a valid Vietnam phone number (0xxx or +84xxx)' };
    case 'email':
      return isValidLinearEmail(value)
        ? { ok: true }
        : { ok: false, code: 'email', message: 'Must be a valid email address' };
    case 'digits_only':
      return DIGITS_ONLY_RE.test(value)
        ? { ok: true }
        : { ok: false, code: 'digits_only', message: 'Must contain digits only (0-9)' };
    case 'alphanumeric_code':
      return ALPHANUMERIC_CODE_RE.test(value)
        ? { ok: true }
        : { ok: false, code: 'alphanumeric_code', message: 'Must contain only letters, digits, hyphens, or underscores' };
  }
}

export function isEffectiveTextValidation(validation: SignFieldValidation | null | undefined): boolean {
  if (!validation) return false;
  return (
    validation.preset !== 'none' ||
    (validation.minLength !== undefined && validation.minLength !== null) ||
    (validation.maxLength !== undefined && validation.maxLength !== null) ||
    (validation.hint !== undefined && validation.hint !== null && validation.hint.trim().length > 0)
  );
}
