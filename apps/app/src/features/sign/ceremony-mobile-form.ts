// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic helpers for Wave 53A Auto-Derived 375px Mobile Form-First Ceremony Mode (/-/sign#<token>, #12993).
// Evaluates mobile viewport eligibility, natural field grouping, and Vietnam MST/CCCD/phone inline format hints.
// 100% deterministic, zero LLM calls, AI-off by design.
import { validateSignTextFieldValue, type EvaluateSignFieldLogicResult, type SignFieldValidation } from '@ludy/kernel-contract';
import type { PublicSignField } from '../../lib/sign-api.ts';
import { isFieldComplete, isFieldFilled, type CeremonyFieldAnswer } from '../../lib/sign-ceremony-validation.ts';
import type { SignFieldType } from '../../lib/sign-fields.ts';
import { orderSignFieldsByPosition, type FieldNavDocumentMeta } from './public-sign-field-nav.ts';
import { validateVietnamMst } from './vietnam-mst.ts';

export const MOBILE_FORM_VIEWPORT_MAX_PX = 768;
export const MOBILE_FORM_MIN_DATA_FIELDS = 2;

export const MOBILE_FORM_DATA_FIELD_TYPES = [
  'text',
  'number',
  'date',
  'dropdown',
  'radio',
  'checkbox',
  'pricing_table',
  'attachment',
] as const satisfies readonly SignFieldType[];

const MOBILE_FORM_DATA_FIELD_SET: ReadonlySet<SignFieldType> = new Set(MOBILE_FORM_DATA_FIELD_TYPES);

const SIGNATURE_FIELD_SET: ReadonlySet<SignFieldType> = new Set(['signature', 'initials', 'stamp']);

export type CeremonyViewMode = 'form' | 'pdf';

export type MobileFormGroupId = 'info' | 'pricing' | 'sign';

export type VietnamFieldFormatKind = 'mst' | 'cccd' | 'phone';

export type VietnamFormatHintStatus = 'empty' | 'valid' | 'warning' | 'invalid';

export type VietnamFormatHintCode =
  | 'mst_hint'
  | 'mst_valid'
  | 'mst_checksum_warn'
  | 'mst_invalid'
  | 'cccd_hint'
  | 'cccd_valid'
  | 'cccd_invalid'
  | 'phone_hint'
  | 'phone_valid'
  | 'phone_invalid';

export interface VietnamFormatHintResult {
  readonly kind: VietnamFieldFormatKind;
  readonly status: VietnamFormatHintStatus;
  readonly normalized: string;
  readonly digitCount: number;
  readonly hintCode: VietnamFormatHintCode;
}

export interface MobileFormGroupSummary {
  readonly id: MobileFormGroupId;
  readonly fields: readonly PublicSignField[];
  readonly totalRequired: number;
  readonly completedRequired: number;
  readonly remainingRequired: number;
  readonly isComplete: boolean;
}

export interface MobileFormGroupedFields {
  readonly info: MobileFormGroupSummary;
  readonly pricing: MobileFormGroupSummary;
  readonly sign: MobileFormGroupSummary;
  readonly dataRequiredTotal: number;
  readonly dataRequiredCompleted: number;
  readonly dataRequiredRemaining: number;
  readonly signRemainingCount: number;
  readonly firstUnfilledSignField: PublicSignField | null;
  readonly hasPricingGroup: boolean;
}

export function isMobileFormDataFieldType(fieldType: SignFieldType): boolean {
  return MOBILE_FORM_DATA_FIELD_SET.has(fieldType);
}

export function countMobileFormDataFields(fields: readonly PublicSignField[]): number {
  let count = 0;
  for (const field of fields) {
    if (MOBILE_FORM_DATA_FIELD_SET.has(field.fieldType)) {
      count += 1;
    }
  }
  return count;
}

/**
 * Returns true when the ceremony has enough non-signature data fields (>= 2) to offer
 * the auto-derived Mobile Form-First mode on small viewports (< 768px).
 */
export function hasMobileFormDataFields(
  fields: readonly PublicSignField[],
  isApproverCeremony?: boolean,
): boolean {
  if (isApproverCeremony) return false;
  return countMobileFormDataFields(fields) >= MOBILE_FORM_MIN_DATA_FIELDS;
}

/**
 * Returns true when the ceremony should default Step 1 to Mobile Form-First mode:
 * viewport < 768px, not an approver-only ceremony, and active signer has >= 2 data fields.
 */
export function shouldDefaultToMobileFormMode(params: {
  viewportWidth: number;
  fields: readonly PublicSignField[];
  isApproverCeremony?: boolean;
}): boolean {
  if (!Number.isFinite(params.viewportWidth) || params.viewportWidth <= 0) {
    return false;
  }
  if (params.viewportWidth >= MOBILE_FORM_VIEWPORT_MAX_PX) {
    return false;
  }
  return hasMobileFormDataFields(params.fields, params.isApproverCeremony);
}

function summarizeGroup(
  id: MobileFormGroupId,
  fields: readonly PublicSignField[],
  answers: Readonly<Record<string, CeremonyFieldAnswer>>,
  logicEval?: EvaluateSignFieldLogicResult,
): MobileFormGroupSummary {
  let totalRequired = 0;
  let completedRequired = 0;
  for (const field of fields) {
    if (field.required) {
      totalRequired += 1;
      if (isFieldComplete(field, answers[field.id], logicEval)) {
        completedRequired += 1;
      }
    }
  }
  const remainingRequired = Math.max(0, totalRequired - completedRequired);
  return {
    id,
    fields,
    totalRequired,
    completedRequired,
    remainingRequired,
    isComplete: remainingRequired === 0,
  };
}

/**
 * Groups visible signer fields naturally for Mobile Form-First Step 1:
 *   1. info: text, number, date, dropdown, radio, checkbox, attachment, image, and non-pricing formulas
 *   2. pricing: pricing_table fields and any formula referencing a pricing_table fieldKey
 *   3. sign: signature, initials, stamp (completed in Step 2 PDF preview + 1-tap sign)
 */
export function groupMobileFormFields(params: {
  visibleFields: readonly PublicSignField[];
  answers: Readonly<Record<string, CeremonyFieldAnswer>>;
  logicEval?: EvaluateSignFieldLogicResult | undefined;
  documents?: readonly FieldNavDocumentMeta[] | undefined;
  doc1Id?: string | null | undefined;
}): MobileFormGroupedFields {
  const ordered = orderSignFieldsByPosition(params.visibleFields, {
    documents: params.documents,
    doc1Id: params.doc1Id,
  });

  const pricingKeys = new Set<string>();
  for (const field of ordered) {
    if (field.fieldType === 'pricing_table' && field.fieldKey) {
      pricingKeys.add(field.fieldKey);
    }
  }

  const infoFields: PublicSignField[] = [];
  const pricingFields: PublicSignField[] = [];
  const signFields: PublicSignField[] = [];

  for (const field of ordered) {
    if (SIGNATURE_FIELD_SET.has(field.fieldType)) {
      signFields.push(field);
    } else if (field.fieldType === 'pricing_table') {
      pricingFields.push(field);
    } else if (field.fieldType === 'formula' && pricingKeys.size > 0 && field.formula?.expression) {
      const refsPricing = Array.from(pricingKeys).some((key) =>
        new RegExp(`\\b${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(field.formula!.expression),
      );
      if (refsPricing) {
        pricingFields.push(field);
      } else {
        infoFields.push(field);
      }
    } else {
      infoFields.push(field);
    }
  }

  const info = summarizeGroup('info', infoFields, params.answers, params.logicEval);
  const pricing = summarizeGroup('pricing', pricingFields, params.answers, params.logicEval);
  const sign = summarizeGroup('sign', signFields, params.answers, params.logicEval);

  const firstUnfilledSignField =
    signFields.find((field) => field.required && !isFieldFilled(field, params.answers[field.id], params.logicEval)) ??
    signFields.find((field) => !isFieldFilled(field, params.answers[field.id], params.logicEval)) ??
    null;

  let signRemainingCount = 0;
  for (const field of signFields) {
    if (!isFieldFilled(field, params.answers[field.id], params.logicEval)) {
      signRemainingCount += 1;
    }
  }

  const dataRequiredTotal = info.totalRequired + pricing.totalRequired;
  const dataRequiredCompleted = info.completedRequired + pricing.completedRequired;
  const dataRequiredRemaining = Math.max(0, dataRequiredTotal - dataRequiredCompleted);

  return {
    info,
    pricing,
    sign,
    dataRequiredTotal,
    dataRequiredCompleted,
    dataRequiredRemaining,
    signRemainingCount,
    firstUnfilledSignField,
    hasPricingGroup: pricingFields.length > 0,
  };
}

function normalizeAsciiText(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u0111/g, 'd')
    .replace(/\u0110/g, 'd')
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const MST_LABEL_RE = /\b(mst|ma so thue|tax code|tax id)\b/;
const CCCD_LABEL_RE = /\b(cccd|cmnd|can cuoc|chung minh|so dinh danh|national id|citizen id)\b/;
const PHONE_LABEL_RE = /\b(sdt|so dien thoai|dien thoai|phone|mobile|zalo|hotline|tel)\b/;
const NON_ID_QUALIFIER_RE =
  /\b(noi cap|ngay cap|cap ngay|issue date|issue place|date of issue|place of issue|email|dia chi|address|ten|name)\b/;

/**
 * Deterministically detects whether a text field expects a Vietnam MST, CCCD/CMND, or phone number
 * based on its validation preset, fieldKey, or visible label.
 * Explicit non-Vietnam validation presets (e.g. email, regex) are never overridden by label heuristics,
 * and metadata labels such as "Nơi cấp CCCD" or "Ngày cấp CCCD" are excluded.
 */
export function detectVietnamFieldFormat(
  field: Pick<PublicSignField, 'fieldType' | 'label' | 'fieldKey' | 'validation'>,
): VietnamFieldFormatKind | null {
  if (field.fieldType !== 'text') return null;

  const preset = field.validation?.preset;
  if (preset === 'vn_mst') return 'mst';
  if (preset === 'vn_cccd') return 'cccd';
  if (preset === 'vn_phone') return 'phone';
  if (preset && preset !== 'none') return null;

  const combined = `${normalizeAsciiText(field.fieldKey)} ${normalizeAsciiText(field.label)}`.trim();
  if (!combined) return null;
  if (NON_ID_QUALIFIER_RE.test(combined)) return null;

  if (MST_LABEL_RE.test(combined)) return 'mst';
  if (CCCD_LABEL_RE.test(combined)) return 'cccd';
  if (PHONE_LABEL_RE.test(combined)) return 'phone';
  return null;
}

const VN_MOBILE_PHONE_RE = /^0[35789]\d{8}$/;
const VN_LANDLINE_PHONE_RE = /^02\d{8,9}$/;
const ALLOWED_DIGITS_SEP_RE = /^[\d\s.+-]+$/;

/**
 * Evaluates inline format hints for Vietnam MST (10/13 digits), CCCD/CMND (9/12 digits),
 * and Vietnam phone numbers. When an explicit kernel validation preset (`vn_mst`, `vn_cccd`,
 * `vn_phone`) is present, valid/invalid status delegates to `validateSignTextFieldValue` so the
 * inline hint never contradicts the submission validator.
 */
export function evaluateVietnamFormatHint(
  kind: VietnamFieldFormatKind,
  rawValue: string | null | undefined,
  validation?: SignFieldValidation | null | undefined,
): VietnamFormatHintResult {
  const trimmed = (rawValue ?? '').trim();
  const hasStrictPreset =
    validation?.preset === 'vn_mst' ||
    validation?.preset === 'vn_cccd' ||
    validation?.preset === 'vn_phone';

  if (kind === 'mst') {
    if (!trimmed) {
      return { kind, status: 'empty', normalized: '', digitCount: 0, hintCode: 'mst_hint' };
    }
    const res = validateVietnamMst(trimmed);
    if (hasStrictPreset && validation) {
      const strict = validateSignTextFieldValue(trimmed, validation);
      return strict.ok
        ? {
            kind,
            status: 'valid',
            normalized: res.normalized || trimmed,
            digitCount: res.digits.length,
            hintCode: 'mst_valid',
          }
        : {
            kind,
            status: 'invalid',
            normalized: res.normalized,
            digitCount: res.digits.length,
            hintCode: 'mst_invalid',
          };
    }
    if (res.valid) {
      if (res.checksumValid === false) {
        return {
          kind,
          status: 'warning',
          normalized: res.normalized,
          digitCount: res.digits.length,
          hintCode: 'mst_checksum_warn',
        };
      }
      return {
        kind,
        status: 'valid',
        normalized: res.normalized,
        digitCount: res.digits.length,
        hintCode: 'mst_valid',
      };
    }
    return {
      kind,
      status: 'invalid',
      normalized: res.normalized,
      digitCount: res.digits.length,
      hintCode: 'mst_invalid',
    };
  }

  if (kind === 'cccd') {
    if (!trimmed) {
      return { kind, status: 'empty', normalized: '', digitCount: 0, hintCode: 'cccd_hint' };
    }
    const digitsOnly = trimmed.replace(/[\s.-]/g, '');
    const digitCount = trimmed.replace(/\D/g, '').length;
    if (hasStrictPreset && validation) {
      const strict = validateSignTextFieldValue(trimmed, validation);
      return strict.ok
        ? { kind, status: 'valid', normalized: trimmed, digitCount, hintCode: 'cccd_valid' }
        : { kind, status: 'invalid', normalized: digitsOnly, digitCount, hintCode: 'cccd_invalid' };
    }
    if (/^\d{9}$/.test(digitsOnly) || /^\d{12}$/.test(digitsOnly)) {
      return {
        kind,
        status: 'valid',
        normalized: digitsOnly,
        digitCount: digitsOnly.length,
        hintCode: 'cccd_valid',
      };
    }
    return {
      kind,
      status: 'invalid',
      normalized: digitsOnly,
      digitCount,
      hintCode: 'cccd_invalid',
    };
  }

  // kind === 'phone'
  if (!trimmed) {
    return { kind, status: 'empty', normalized: '', digitCount: 0, hintCode: 'phone_hint' };
  }
  if (hasStrictPreset && validation) {
    const strict = validateSignTextFieldValue(trimmed, validation);
    const digits = trimmed.replace(/\D/g, '');
    return strict.ok
      ? { kind, status: 'valid', normalized: trimmed, digitCount: digits.length, hintCode: 'phone_valid' }
      : { kind, status: 'invalid', normalized: digits, digitCount: digits.length, hintCode: 'phone_invalid' };
  }
  if (!ALLOWED_DIGITS_SEP_RE.test(trimmed)) {
    const digits = trimmed.replace(/\D/g, '');
    return { kind, status: 'invalid', normalized: digits, digitCount: digits.length, hintCode: 'phone_invalid' };
  }
  let compact = trimmed.replace(/[\s.-]/g, '');
  if (compact.startsWith('+84')) {
    compact = `0${compact.slice(3)}`;
  } else if (compact.startsWith('84') && compact.length >= 11) {
    compact = `0${compact.slice(2)}`;
  }
  const digitCount = compact.replace(/\D/g, '').length;
  if (VN_MOBILE_PHONE_RE.test(compact) || VN_LANDLINE_PHONE_RE.test(compact)) {
    return {
      kind,
      status: 'valid',
      normalized: compact,
      digitCount: compact.length,
      hintCode: 'phone_valid',
    };
  }
  return {
    kind,
    status: 'invalid',
    normalized: compact,
    digitCount,
    hintCode: 'phone_invalid',
  };
}
