// SPDX-License-Identifier: AGPL-3.0-only
// Pure TS models, pure-TS chunked RFC 4648 base64 encoder (Hermes-safe, zero Node binary globals),
// 5 MiB + magic-byte receipt validation, decimal-string money validation, biometric salary-advance gate,
// Art. 101 cap guards, and Ly deterministic fallback resolvers (issue #9619).

import type { LudyClient } from '@ludy/client';
import type { QueryClient } from '@tanstack/react-query';
import type { MessageKey } from '../../i18n.ts';
import type { Locale } from '../approvals/format.ts';
import { isPositiveMoney } from '../approvals/format.ts';
import { readErrorCodeAndStatus } from '../approvals/model.ts';
import { sanitizeReceiptFilename, sniffReceiptBytes } from '../capture/validation.ts';
import { formatHrMoney } from './currency.ts';
import {
  classifyHrActionError,
  hrFailureMessageKey,
  type HrActionFailureReason,
} from './model.ts';
import { createPayslipGate } from './payslip-gate.ts';

export type HrSelfTripListResult = Awaited<
  ReturnType<LudyClient['hr']['self']['businessTrips']['list']>
>;
export type HrTripRequestView = HrSelfTripListResult['items'][number];
export type HrBusinessTripStatus = HrTripRequestView['status'];
export type HrSelfTripSubmitResult = Awaited<
  ReturnType<LudyClient['hr']['self']['businessTrips']['submit']>
>;
export type HrTripActionResult = Awaited<
  ReturnType<LudyClient['hr']['self']['businessTrips']['cancel']>
>;

export type HrSelfTripExpenseListResult = Awaited<
  ReturnType<LudyClient['hr']['self']['businessTripExpenses']['list']>
>;
export type HrTripExpenseView = HrSelfTripExpenseListResult['items'][number];
export type HrTripExpenseCategory = HrTripExpenseView['category'];
export type HrTripExpenseStatus = HrTripExpenseView['status'];
export type HrReceiptAttachmentMeta = NonNullable<HrTripExpenseView['receipt']>;
export type HrReceiptOcrAllowedMime = HrReceiptAttachmentMeta['mimeType'];
export type HrReceiptOcrAutofillResult = Awaited<
  ReturnType<LudyClient['hr']['self']['businessTripExpenses']['ocrAutofill']>
>;
export type HrReceiptOcrDraft = NonNullable<HrReceiptOcrAutofillResult['draft']>;
export type HrSelfTripExpenseDuplicateCheckResult = Awaited<
  ReturnType<LudyClient['hr']['self']['businessTripExpenses']['checkDuplicate']>
>;
export type HrTripExpenseActionResult = Awaited<
  ReturnType<LudyClient['hr']['self']['businessTripExpenses']['submit']>
>;

export type HrSelfAdvanceListResult = Awaited<
  ReturnType<LudyClient['hr']['self']['salaryAdvance']['list']>
>;
export type HrAdvanceRequestView = HrSelfAdvanceListResult['items'][number];
export type HrSalaryAdvanceStatus = HrAdvanceRequestView['status'];
export type HrSalaryAdvanceReasonKind = NonNullable<HrAdvanceRequestView['advanceReasonKind']>;
export type HrSelfAdvancePreviewResult = Awaited<
  ReturnType<LudyClient['hr']['self']['salaryAdvance']['preview']>
>;
export type HrSelfAdvanceSummaryResult = Awaited<
  ReturnType<LudyClient['hr']['self']['salaryAdvance']['summary']>
>;
export type HrSelfAdvanceSubmitResult = Awaited<
  ReturnType<LudyClient['hr']['self']['salaryAdvance']['submit']>
>;
export type HrAdvanceActionResult = Awaited<
  ReturnType<LudyClient['hr']['self']['salaryAdvance']['cancel']>
>;

export const HR_SALARY_ADVANCE_QUERY_PREFIX = ['hr', 'salary-advance'] as const;

export const HR_RECEIPT_OCR_MAX_BYTES = 5 * 1024 * 1024;
export const HR_TRIP_DESTINATION_MAX = 200;
export const HR_TRIP_PURPOSE_MAX = 2000;
export const HR_EXPENSE_VENDOR_MAX = 200;
export const HR_EXPENSE_INVOICE_MAX = 100;
export const HR_EXPENSE_DESCRIPTION_MAX = 1000;
export const HR_ADVANCE_REASON_MAX = 2000;
export const HR_ADVANCE_CAP_OVERRIDE_MAX = 500;
export const HR_ADVANCE_INSTALLMENT_MIN = 1;
export const HR_ADVANCE_INSTALLMENT_MAX = 12;

export const HR_TRIP_EXPENSE_CATEGORIES: readonly HrTripExpenseCategory[] = [
  'transport',
  'lodging',
  'meal',
  'client_hospitality',
  'other',
];

export const HR_SALARY_ADVANCE_REASON_KINDS: readonly HrSalaryAdvanceReasonKind[] = [
  'general',
  'civic_duty',
];

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const NUMERIC_14_2_RE = /^\d{1,12}(?:\.\d{1,2})?$/;
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const DEFAULT_BASE64_CHUNK_BYTES = 12_288;

export type TripsAdvanceFailureReason =
  | HrActionFailureReason
  | 'biometric-locked'
  | 'invalid-destination'
  | 'invalid-purpose'
  | 'invalid-start-date'
  | 'invalid-end-date'
  | 'end-before-start'
  | 'invalid-amount'
  | 'trip-required'
  | 'invalid-expense-date'
  | 'trip-not-approved'
  | 'receipt-empty'
  | 'receipt-too-large'
  | 'receipt-unsupported-type'
  | 'receipt-invalid-source'
  | 'receipt-read-failed'
  | 'invalid-month'
  | 'invalid-reason'
  | 'invalid-installments'
  | 'invalid-override-note'
  | 'cap-exceeded'
  | 'invalid-schedule'
  | 'invalid-state'
  | 'rate-limited';

export function classifyTripsAdvanceError(error: unknown): {
  reason: TripsAdvanceFailureReason;
  code: string | null;
  status: number | null;
  message: string;
} {
  const { code, status, message } = readErrorCodeAndStatus(error);
  const base = classifyHrActionError(error);
  if (
    base.reason === 'kernel-step-up' ||
    base.reason === 'auth' ||
    base.reason === 'module-disabled' ||
    base.reason === 'not-linked' ||
    base.reason === 'employee-ended' ||
    base.reason === 'forbidden'
  ) {
    return base;
  }

  switch (code) {
    case 'HR_EMPLOYEE_ERASED':
      return { reason: 'employee-ended', code, status, message };
    case 'HR_BUSINESS_TRIP_NOT_FOUND':
    case 'HR_TRIP_EXPENSE_NOT_FOUND':
    case 'HR_SALARY_ADVANCE_NOT_FOUND':
      return { reason: 'not-found', code, status, message };
    case 'HR_BUSINESS_TRIP_INVALID_STATE':
    case 'HR_TRIP_EXPENSE_INVALID_STATE':
    case 'HR_SALARY_ADVANCE_INVALID_STATE':
      return { reason: 'invalid-state', code, status, message };
    case 'HR_BUSINESS_TRIP_NOT_APPROVED':
      return { reason: 'trip-not-approved', code, status, message };
    case 'HR_SALARY_ADVANCE_CAP_EXCEEDED':
      return { reason: 'cap-exceeded', code, status, message };
    case 'HR_ADVANCE_SCHEDULE_INVALID':
      return { reason: 'invalid-schedule', code, status, message };
    case 'HR_RECEIPT_OCR_TOO_LARGE':
      return { reason: 'receipt-too-large', code, status, message };
    case 'HR_RECEIPT_OCR_INVALID':
      return { reason: 'receipt-unsupported-type', code, status, message };
    case 'RATE_LIMITED':
      return { reason: 'rate-limited', code, status, message };
    default:
      if (status === 413) {
        return { reason: 'receipt-too-large', code, status, message };
      }
      if (status === 429) {
        return { reason: 'rate-limited', code, status, message };
      }
      return base;
  }
}

export function tripsAdvanceFailureMessageKey(reason: TripsAdvanceFailureReason): MessageKey {
  switch (reason) {
    case 'biometric-locked':
      return 'hr.tripsAdvance.advance.gateLockedPlaceholder';
    case 'employee-ended':
      return 'hr.tripsAdvance.employeeEnded';
    case 'invalid-destination':
      return 'hr.tripsAdvance.error.invalidDestination';
    case 'invalid-purpose':
      return 'hr.tripsAdvance.error.invalidPurpose';
    case 'invalid-start-date':
      return 'hr.tripsAdvance.error.invalidStartDate';
    case 'invalid-end-date':
      return 'hr.tripsAdvance.error.invalidEndDate';
    case 'end-before-start':
      return 'hr.tripsAdvance.error.endBeforeStart';
    case 'invalid-amount':
      return 'hr.tripsAdvance.error.invalidAmount';
    case 'trip-required':
      return 'hr.tripsAdvance.error.tripRequired';
    case 'invalid-expense-date':
      return 'hr.tripsAdvance.error.invalidExpenseDate';
    case 'trip-not-approved':
      return 'hr.tripsAdvance.error.tripNotApproved';
    case 'receipt-empty':
      return 'hr.tripsAdvance.error.receiptEmpty';
    case 'receipt-too-large':
      return 'hr.tripsAdvance.error.receiptTooLarge';
    case 'receipt-unsupported-type':
      return 'hr.tripsAdvance.error.receiptUnsupportedType';
    case 'receipt-invalid-source':
      return 'hr.tripsAdvance.error.receiptInvalidSource';
    case 'receipt-read-failed':
      return 'hr.tripsAdvance.error.receiptReadFailed';
    case 'invalid-month':
      return 'hr.tripsAdvance.error.invalidMonth';
    case 'invalid-reason':
      return 'hr.tripsAdvance.error.invalidReason';
    case 'invalid-installments':
      return 'hr.tripsAdvance.error.invalidInstallments';
    case 'invalid-override-note':
      return 'hr.tripsAdvance.error.invalidOverrideNote';
    case 'cap-exceeded':
      return 'hr.tripsAdvance.error.capExceeded';
    case 'invalid-schedule':
      return 'hr.tripsAdvance.error.invalidSchedule';
    case 'invalid-state':
      return 'hr.tripsAdvance.error.invalidState';
    case 'rate-limited':
      return 'hr.tripsAdvance.error.rateLimited';
    default:
      return hrFailureMessageKey(reason);
  }
}

export function hrTripsQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
): readonly ['hr', 'trips', string, string, string] {
  return ['hr', 'trips', serverUrl, orgSlug, userId ?? ''] as const;
}

export function hrTripExpensesQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  tripRequestId = '',
): readonly ['hr', 'trip-expenses', string, string, string, string] {
  return ['hr', 'trip-expenses', serverUrl, orgSlug, userId ?? '', tripRequestId] as const;
}

export function hrSalaryAdvanceQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  subKey: 'list' | 'preview',
  ...extra: readonly (string | number)[]
): readonly (string | number)[] {
  return ['hr', 'salary-advance', serverUrl, orgSlug, userId ?? '', subKey, ...extra] as const;
}

type SalaryAdvanceQueryClientPort = Pick<QueryClient, 'removeQueries'> &
  Partial<Pick<QueryClient, 'cancelQueries'>>;

export function purgeSalaryAdvanceQueries(qc: SalaryAdvanceQueryClientPort): void {
  void Promise.resolve(qc.cancelQueries?.({ queryKey: HR_SALARY_ADVANCE_QUERY_PREFIX })).catch(
    () => undefined,
  );
  qc.removeQueries({ queryKey: HR_SALARY_ADVANCE_QUERY_PREFIX });
}

export function createSalaryAdvanceGate(deps: {
  authenticate: (prompt: string) => Promise<boolean>;
  level?: () => Promise<'none' | 'passcode' | 'biometric'>;
  purgeQueries: () => void;
  isScopeActive?: () => boolean;
}) {
  return createPayslipGate(deps);
}

/**
 * Pure-TS chunked RFC 4648 base64 encoder with zero Node global dependencies (Hermes-safe).
 * Processes bytes in 3-byte aligned chunks to avoid call-stack overflow on large byte arrays up to 5 MiB.
 */
export function encodeBytesToBase64Chunked(
  bytes: Uint8Array,
  chunkBytes: number = DEFAULT_BASE64_CHUNK_BYTES,
): string {
  const len = bytes.byteLength;
  if (len === 0) return '';
  const safeChunk =
    Number.isFinite(chunkBytes) && chunkBytes >= 3 ? chunkBytes : DEFAULT_BASE64_CHUNK_BYTES;
  const alignedChunk = Math.max(3, Math.floor(safeChunk / 3) * 3);
  const chunks: string[] = [];

  for (let offset = 0; offset < len; offset += alignedChunk) {
    const end = Math.min(offset + alignedChunk, len);
    let out = '';
    for (let i = offset; i < end; i += 3) {
      const b0 = bytes[i] ?? 0;
      const hasB1 = i + 1 < len;
      const hasB2 = i + 2 < len;
      const b1 = hasB1 ? (bytes[i + 1] ?? 0) : 0;
      const b2 = hasB2 ? (bytes[i + 2] ?? 0) : 0;
      const triple = (b0 << 16) | (b1 << 8) | b2;
      out +=
        (BASE64_ALPHABET[(triple >>> 18) & 0x3f] ?? '') +
        (BASE64_ALPHABET[(triple >>> 12) & 0x3f] ?? '') +
        (hasB1 ? (BASE64_ALPHABET[(triple >>> 6) & 0x3f] ?? '') : '=') +
        (hasB2 ? (BASE64_ALPHABET[triple & 0x3f] ?? '') : '=');
    }
    chunks.push(out);
  }
  return chunks.join('');
}

export function validateReceiptBytesForHrOcr(params: {
  bytes: Uint8Array;
  filename: string;
}):
  | { ok: true; mimeType: HrReceiptOcrAllowedMime; filename: string; sizeBytes: number }
  | { ok: false; reason: 'receipt-empty' | 'receipt-too-large' | 'receipt-unsupported-type' } {
  const sizeBytes = params.bytes.byteLength;
  if (sizeBytes === 0) {
    return { ok: false, reason: 'receipt-empty' };
  }
  if (sizeBytes > HR_RECEIPT_OCR_MAX_BYTES) {
    return { ok: false, reason: 'receipt-too-large' };
  }
  const sniffed = sniffReceiptBytes(params.bytes);
  if (!sniffed) {
    return { ok: false, reason: 'receipt-unsupported-type' };
  }
  return {
    ok: true,
    mimeType: sniffed,
    filename: sanitizeReceiptFilename(params.filename, sniffed),
    sizeBytes,
  };
}

export function isValidCalendarDate(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  const match = DATE_RE.exec(trimmed);
  if (!match) return false;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const probe = new Date(Date.UTC(y, m - 1, d));
  return (
    probe.getUTCFullYear() === y &&
    probe.getUTCMonth() === m - 1 &&
    probe.getUTCDate() === d
  );
}

export function isValidYearMonth(raw: string | null | undefined): boolean {
  return typeof raw === 'string' && MONTH_RE.test(raw.trim());
}

/**
 * Normalizes a non-negative VND/decimal string strictly according to the active locale without JS floating-point math.
 * In `vi`, `.` is strictly thousands grouping (`1.500.000`, `1.500`) and `,` is decimal (`1.500,50`).
 * In `en`, `,` is strictly thousands grouping (`1,500,000`, `1,500`) and `.` is decimal (`1,500.50`).
 * Ambiguous inputs such as `1.50` in `vi` or `1,50` in `en` are rejected to prevent 1000x parsing mistakes.
 */
export function normalizeNonNegativeMoneyInput(
  raw: string | null | undefined,
  allowEmptyAsZero = false,
  locale: Locale = 'vi',
): { ok: true; value: string } | { ok: false } {
  if (raw === null || raw === undefined) {
    return allowEmptyAsZero ? { ok: true, value: '0' } : { ok: false };
  }
  const stripped = raw.replace(/\s+/g, '').replace(/[₫đ]/gi, '').trim();
  if (!stripped) {
    return allowEmptyAsZero ? { ok: true, value: '0' } : { ok: false };
  }
  if (!/^\d[\d.,]*$/.test(stripped) || /[.,]{2,}/.test(stripped) || /[.,]$/.test(stripped)) {
    return { ok: false };
  }

  const groupSep = locale === 'vi' ? '.' : ',';
  const decimalSep = locale === 'vi' ? ',' : '.';
  const decParts = stripped.split(decimalSep);
  if (decParts.length > 2) {
    return { ok: false };
  }

  const intSegment = decParts[0] ?? '';
  const fracSegment = decParts.length === 2 ? (decParts[1] ?? '') : '';
  if (!intSegment) {
    return { ok: false };
  }
  if (decParts.length === 2) {
    if (fracSegment.length < 1 || fracSegment.length > 2 || !/^\d+$/.test(fracSegment)) {
      return { ok: false };
    }
  }

  let plainInt: string;
  if (intSegment.includes(groupSep)) {
    const groups = intSegment.split(groupSep);
    const head = groups[0] ?? '';
    const validHead = head.length >= 1 && head.length <= 3 && !/^0+$/.test(head);
    if (!validHead || !groups.slice(1).every((part) => part.length === 3 && /^\d{3}$/.test(part))) {
      return { ok: false };
    }
    plainInt = groups.join('');
  } else {
    if (!/^\d+$/.test(intSegment)) {
      return { ok: false };
    }
    plainInt = intSegment;
  }

  const normalizedInt = plainInt.replace(/^0+(?=\d)/, '') || '0';
  const normalizedFrac = fracSegment.replace(/0+$/, '');
  const finalValue = normalizedFrac ? `${normalizedInt}.${normalizedFrac}` : normalizedInt;

  if (!NUMERIC_14_2_RE.test(finalValue)) {
    return { ok: false };
  }
  return { ok: true, value: finalValue };
}

export function normalizePositiveMoneyInput(
  raw: string | null | undefined,
  locale: Locale = 'vi',
): { ok: true; value: string } | { ok: false } {
  const parsed = normalizeNonNegativeMoneyInput(raw, false, locale);
  if (!parsed.ok) return parsed;
  if (!isPositiveMoney(parsed.value)) return { ok: false };
  return parsed;
}

export function formatTripsAdvanceMoney(
  raw: string | null | undefined,
  locale: Locale = 'vi',
  currency = 'VND',
): string {
  return formatHrMoney(raw, currency, locale);
}

export function formatCanonicalAmountForInput(raw: string, locale: Locale): string {
  const trimmed = raw.trim();
  return locale === 'vi' ? trimmed.replace('.', ',') : trimmed;
}

function cleanTextNoNul(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  return raw.replaceAll('\u0000', '').trim();
}

export interface BusinessTripDraft {
  destination: string;
  purpose: string;
  startOn: string;
  endOn: string;
  estimatedAllowance: string;
}

/**
 * The business-trip form after a successful submit, derived only from the draft that was
 * sent. The view locks every trip input while the request is in flight, so the dates stay
 * as submitted and the destination, purpose and estimated amount are cleared.
 */
export function nextBusinessTripFormAfterSubmit(submitted: BusinessTripDraft): BusinessTripDraft {
  return {
    destination: '',
    purpose: '',
    startOn: submitted.startOn,
    endOn: submitted.endOn,
    estimatedAllowance: '0',
  };
}

export function buildSelfTripsListInput(input?: {
  status?: HrBusinessTripStatus;
  limit?: number;
}): Parameters<LudyClient['hr']['self']['businessTrips']['list']>[0] {
  const limit =
    typeof input?.limit === 'number' && Number.isInteger(input.limit)
      ? Math.max(1, Math.min(200, input.limit))
      : 100;
  return {
    ...(input?.status ? { status: input.status } : {}),
    limit,
  };
}

export function buildSelfTripSubmitInput(
  draft: BusinessTripDraft,
  locale: Locale = 'vi',
):
  | { ok: true; payload: Parameters<LudyClient['hr']['self']['businessTrips']['submit']>[0] }
  | {
      ok: false;
      reason:
        | 'invalid-destination'
        | 'invalid-purpose'
        | 'invalid-start-date'
        | 'invalid-end-date'
        | 'end-before-start'
        | 'invalid-amount';
    } {
  const destination = cleanTextNoNul(draft.destination);
  if (destination.length === 0 || destination.length > HR_TRIP_DESTINATION_MAX) {
    return { ok: false, reason: 'invalid-destination' };
  }
  const purpose = cleanTextNoNul(draft.purpose);
  if (purpose.length === 0 || purpose.length > HR_TRIP_PURPOSE_MAX) {
    return { ok: false, reason: 'invalid-purpose' };
  }
  const startOn = draft.startOn.trim();
  if (!isValidCalendarDate(startOn)) {
    return { ok: false, reason: 'invalid-start-date' };
  }
  const endOn = draft.endOn.trim();
  if (!isValidCalendarDate(endOn)) {
    return { ok: false, reason: 'invalid-end-date' };
  }
  if (endOn < startOn) {
    return { ok: false, reason: 'end-before-start' };
  }
  const allowance = normalizeNonNegativeMoneyInput(draft.estimatedAllowance, true, locale);
  if (!allowance.ok) {
    return { ok: false, reason: 'invalid-amount' };
  }
  return {
    ok: true,
    payload: {
      destination,
      purpose,
      startOn,
      endOn,
      estimatedAllowance: allowance.value,
    },
  };
}

export function buildTripCancelInput(
  requestId: string,
): Parameters<LudyClient['hr']['self']['businessTrips']['cancel']>[0] {
  return { requestId: requestId.trim() };
}

export interface TripExpenseDraft {
  tripRequestId: string;
  category: HrTripExpenseCategory;
  expenseOn: string;
  amount: string;
  vendorName?: string | null;
  invoiceNumber?: string | null;
  description?: string | null;
  receipt?: HrReceiptAttachmentMeta | null;
  ocrSuggested?: boolean;
  saveAsDraft?: boolean;
}

export function buildSelfTripExpensesListInput(input?: {
  tripRequestId?: string | null;
  status?: HrTripExpenseStatus;
  limit?: number;
}): Parameters<LudyClient['hr']['self']['businessTripExpenses']['list']>[0] {
  const limit =
    typeof input?.limit === 'number' && Number.isInteger(input.limit)
      ? Math.max(1, Math.min(200, input.limit))
      : 100;
  const cleanTripId = input?.tripRequestId?.trim();
  return {
    ...(cleanTripId ? { tripRequestId: cleanTripId } : {}),
    ...(input?.status ? { status: input.status } : {}),
    limit,
  };
}

export function buildTripExpenseDuplicateCheckInput(params: {
  expenseOn: string;
  amount: string;
  invoiceNumber?: string | null;
  receiptSha256?: string | null;
  locale?: Locale;
}):
  | {
      ok: true;
      payload: Parameters<LudyClient['hr']['self']['businessTripExpenses']['checkDuplicate']>[0];
    }
  | { ok: false; reason: 'invalid-expense-date' | 'invalid-amount' } {
  const expenseOn = params.expenseOn.trim();
  if (!isValidCalendarDate(expenseOn)) {
    return { ok: false, reason: 'invalid-expense-date' };
  }
  const amount = normalizePositiveMoneyInput(params.amount, params.locale);
  if (!amount.ok) {
    return { ok: false, reason: 'invalid-amount' };
  }
  const invoiceNumber = cleanTextNoNul(params.invoiceNumber).slice(0, HR_EXPENSE_INVOICE_MAX);
  const sha = params.receiptSha256?.trim().toLowerCase() ?? '';
  return {
    ok: true,
    payload: {
      expenseOn,
      amount: amount.value,
      ...(invoiceNumber ? { invoiceNumber } : {}),
      ...(SHA256_HEX_RE.test(sha) ? { receiptSha256: sha } : {}),
    },
  };
}

export function buildSelfTripExpenseSubmitInput(
  draft: TripExpenseDraft,
  locale: Locale = 'vi',
):
  | { ok: true; payload: Parameters<LudyClient['hr']['self']['businessTripExpenses']['submit']>[0] }
  | { ok: false; reason: 'trip-required' | 'invalid-expense-date' | 'invalid-amount' } {
  const tripRequestId = draft.tripRequestId.trim();
  if (!tripRequestId) {
    return { ok: false, reason: 'trip-required' };
  }
  const expenseOn = draft.expenseOn.trim();
  if (!isValidCalendarDate(expenseOn)) {
    return { ok: false, reason: 'invalid-expense-date' };
  }
  const amount = normalizePositiveMoneyInput(draft.amount, locale);
  if (!amount.ok) {
    return { ok: false, reason: 'invalid-amount' };
  }

  const vendorName = cleanTextNoNul(draft.vendorName).slice(0, HR_EXPENSE_VENDOR_MAX);
  const invoiceNumber = cleanTextNoNul(draft.invoiceNumber).slice(0, HR_EXPENSE_INVOICE_MAX);
  const description = cleanTextNoNul(draft.description).slice(0, HR_EXPENSE_DESCRIPTION_MAX);
  const receiptFilename = draft.receipt ? cleanTextNoNul(draft.receipt.filename).slice(0, 255) : '';
  const validReceipt =
    draft.receipt &&
    receiptFilename.length > 0 &&
    Number.isInteger(draft.receipt.sizeBytes) &&
    draft.receipt.sizeBytes >= 1 &&
    draft.receipt.sizeBytes <= HR_RECEIPT_OCR_MAX_BYTES &&
    SHA256_HEX_RE.test(draft.receipt.sha256)
      ? {
          filename: receiptFilename,
          mimeType: draft.receipt.mimeType,
          sizeBytes: draft.receipt.sizeBytes,
          sha256: draft.receipt.sha256,
        }
      : undefined;

  return {
    ok: true,
    payload: {
      tripRequestId,
      category: draft.category,
      expenseOn,
      amount: amount.value,
      ...(vendorName ? { vendorName } : {}),
      ...(invoiceNumber ? { invoiceNumber } : {}),
      ...(description ? { description } : {}),
      ...(validReceipt ? { receipt: validReceipt } : {}),
      ocrSuggested: draft.ocrSuggested ?? false,
      saveAsDraft: draft.saveAsDraft ?? false,
    },
  };
}

export function buildTripExpenseRefInput(
  expenseId: string,
): Parameters<LudyClient['hr']['self']['businessTripExpenses']['cancel']>[0] {
  return { expenseId: expenseId.trim() };
}

export interface SalaryAdvanceDraft {
  month: string;
  amount: string;
  reason: string;
  installmentMonths: number;
  advanceReasonKind: HrSalaryAdvanceReasonKind;
  capOverrideNote?: string | null;
}

export function buildSelfAdvanceListInput(input?: {
  status?: HrSalaryAdvanceStatus;
  month?: string | null;
  limit?: number;
}): Parameters<LudyClient['hr']['self']['salaryAdvance']['list']>[0] {
  const limit =
    typeof input?.limit === 'number' && Number.isInteger(input.limit)
      ? Math.max(1, Math.min(200, input.limit))
      : 100;
  const month = input?.month?.trim();
  return {
    ...(input?.status ? { status: input.status } : {}),
    ...(month && isValidYearMonth(month) ? { month } : {}),
    limit,
  };
}

export function buildSelfAdvancePreviewInput(params: {
  month: string;
  amount?: string | null;
  installmentMonths?: number;
  advanceReasonKind?: HrSalaryAdvanceReasonKind;
  locale?: Locale;
}):
  | { ok: true; payload: Parameters<LudyClient['hr']['self']['salaryAdvance']['preview']>[0] }
  | { ok: false; reason: 'invalid-month' | 'invalid-amount' | 'invalid-installments' } {
  const month = params.month.trim();
  if (!isValidYearMonth(month)) {
    return { ok: false, reason: 'invalid-month' };
  }
  const amount = normalizeNonNegativeMoneyInput(params.amount, true, params.locale);
  if (!amount.ok) {
    return { ok: false, reason: 'invalid-amount' };
  }
  const installmentMonths = params.installmentMonths ?? 1;
  if (
    !Number.isInteger(installmentMonths) ||
    installmentMonths < HR_ADVANCE_INSTALLMENT_MIN ||
    installmentMonths > HR_ADVANCE_INSTALLMENT_MAX
  ) {
    return { ok: false, reason: 'invalid-installments' };
  }
  return {
    ok: true,
    payload: {
      month,
      amount: amount.value,
      installmentMonths,
      advanceReasonKind: params.advanceReasonKind ?? 'general',
    },
  };
}

export function buildSelfAdvanceSummaryInput(params: {
  month: string;
  amount?: string | null;
  installmentMonths?: number;
  advanceReasonKind?: HrSalaryAdvanceReasonKind;
  lang: Locale;
}):
  | { ok: true; payload: Parameters<LudyClient['hr']['self']['salaryAdvance']['summary']>[0] }
  | { ok: false; reason: 'invalid-month' | 'invalid-amount' | 'invalid-installments' } {
  const built = buildSelfAdvancePreviewInput({ ...params, locale: params.lang });
  if (!built.ok) return built;
  return {
    ok: true,
    payload: {
      ...built.payload,
      lang: params.lang,
    },
  };
}

export function buildSelfAdvanceSubmitInput(
  draft: SalaryAdvanceDraft,
  options?: { allowCapOverrideNote?: boolean; locale?: Locale },
):
  | { ok: true; payload: Parameters<LudyClient['hr']['self']['salaryAdvance']['submit']>[0] }
  | {
      ok: false;
      reason:
        | 'invalid-month'
        | 'invalid-amount'
        | 'invalid-reason'
        | 'invalid-installments'
        | 'invalid-override-note';
    } {
  const month = draft.month.trim();
  if (!isValidYearMonth(month)) {
    return { ok: false, reason: 'invalid-month' };
  }
  const amount = normalizePositiveMoneyInput(draft.amount, options?.locale);
  if (!amount.ok) {
    return { ok: false, reason: 'invalid-amount' };
  }
  const reason = cleanTextNoNul(draft.reason);
  if (reason.length === 0 || reason.length > HR_ADVANCE_REASON_MAX) {
    return { ok: false, reason: 'invalid-reason' };
  }
  const installmentMonths = draft.installmentMonths;
  if (
    !Number.isInteger(installmentMonths) ||
    installmentMonths < HR_ADVANCE_INSTALLMENT_MIN ||
    installmentMonths > HR_ADVANCE_INSTALLMENT_MAX
  ) {
    return { ok: false, reason: 'invalid-installments' };
  }
  const allowOverride = options?.allowCapOverrideNote ?? true;
  let overrideToInclude: string | undefined;
  if (allowOverride) {
    const rawOverride = draft.capOverrideNote ?? '';
    if (rawOverride.includes('\u0000')) {
      return { ok: false, reason: 'invalid-override-note' };
    }
    const overrideTrimmed = rawOverride.trim();
    if (overrideTrimmed.length > HR_ADVANCE_CAP_OVERRIDE_MAX) {
      return { ok: false, reason: 'invalid-override-note' };
    }
    if (overrideTrimmed.length > 0) {
      overrideToInclude = overrideTrimmed;
    }
  }

  return {
    ok: true,
    payload: {
      month,
      amount: amount.value,
      reason,
      installmentMonths,
      advanceReasonKind: draft.advanceReasonKind,
      ...(overrideToInclude ? { capOverrideNote: overrideToInclude } : {}),
    },
  };
}

/**
 * The salary-advance form after a successful submit, derived only from the draft that was
 * sent. The view locks every advance input while the request is in flight, so the form and
 * the success notice always describe the same request: the month, deduction periods and
 * reason kind stay as submitted, and the amount, reason and cap override note are cleared.
 */
export function nextSalaryAdvanceFormAfterSubmit(submitted: SalaryAdvanceDraft): {
  month: string;
  amount: string;
  reason: string;
  installmentMonths: number;
  advanceReasonKind: HrSalaryAdvanceReasonKind;
  capOverrideNote: string;
} {
  return {
    month: submitted.month,
    amount: '',
    reason: '',
    installmentMonths: submitted.installmentMonths,
    advanceReasonKind: submitted.advanceReasonKind,
    capOverrideNote: '',
  };
}

export function buildAdvanceCancelInput(
  requestId: string,
): Parameters<LudyClient['hr']['self']['salaryAdvance']['cancel']>[0] {
  return { requestId: requestId.trim() };
}

export function evaluateSalaryAdvanceSubmitGuard(params: {
  gateUnlocked: boolean;
  isReadOnly: boolean;
  employeeEnded: boolean;
  preview: HrSelfAdvancePreviewResult | null;
  previewSyncPending: boolean;
  draft: SalaryAdvanceDraft;
  locale?: Locale;
}): {
  canSubmit: boolean;
  showCapOverrideNote: boolean;
  blockedByCap: boolean;
  payrollRunLocked: boolean;
  hasLockedInstallments: boolean;
} {
  const { gateUnlocked, isReadOnly, employeeEnded, preview, previewSyncPending, draft, locale } = params;
  const blockedByCap = Boolean(preview?.blockedByCap);
  const payrollRunLocked = Boolean(preview?.payrollRunLocked);
  const hasLockedInstallments = Boolean(preview && preview.lockedInstallmentMonths.length > 0);
  const showCapOverrideNote = Boolean(
    preview && preview.exceedsStatutoryCap && preview.capMode === 'warn' && !preview.blockedByCap,
  );
  const built = buildSelfAdvanceSubmitInput(draft, {
    allowCapOverrideNote: showCapOverrideNote,
    locale,
  });
  const canSubmit =
    gateUnlocked &&
    !isReadOnly &&
    !employeeEnded &&
    preview !== null &&
    !previewSyncPending &&
    !blockedByCap &&
    !payrollRunLocked &&
    !hasLockedInstallments &&
    built.ok;

  return {
    canSubmit,
    showCapOverrideNote,
    blockedByCap,
    payrollRunLocked,
    hasLockedInstallments,
  };
}

export function resolveSalaryAdvanceSummaryDisplay(result: HrSelfAdvanceSummaryResult): {
  text: string;
  usedAi: boolean;
  status: HrSelfAdvanceSummaryResult['status'];
  highlights: string[];
  tainted: true;
} {
  const aiText = result.summary?.trim() ?? '';
  const usedAi = result.status === 'used' && aiText.length > 0;
  return {
    text: usedAi ? aiText : result.deterministicSummary,
    usedAi,
    status: result.status,
    highlights: result.highlights,
    tainted: result.tainted,
  };
}

export function buildExpenseDuplicateTupleKey(params: {
  expenseOn: string;
  amount: string;
  invoiceNumber?: string | null;
  receiptSha256?: string | null;
  locale?: Locale;
}): string {
  const parsedAmount = normalizePositiveMoneyInput(params.amount, params.locale);
  const normalizedAmount = parsedAmount.ok ? parsedAmount.value : params.amount.trim();
  return [
    params.expenseOn.trim(),
    normalizedAmount,
    cleanTextNoNul(params.invoiceNumber).toLowerCase(),
    (params.receiptSha256 ?? '').trim().toLowerCase(),
  ].join('|');
}

export function workflowStatusBadgeTone(
  status: HrBusinessTripStatus | HrTripExpenseStatus | HrSalaryAdvanceStatus,
): 'info' | 'warn' | 'danger' | 'success' {
  if (status === 'approved') return 'success';
  if (status === 'rejected') return 'danger';
  if (status === 'pending_l1' || status === 'pending_final' || status === 'submitted') return 'warn';
  return 'info';
}

export function workflowStatusMessageKey(
  status: HrBusinessTripStatus | HrTripExpenseStatus | HrSalaryAdvanceStatus,
): MessageKey {
  switch (status) {
    case 'pending_l1':
      return 'hr.tripsAdvance.statuses.pending_l1';
    case 'pending_final':
      return 'hr.tripsAdvance.statuses.pending_final';
    case 'draft':
      return 'hr.tripsAdvance.statuses.draft';
    case 'submitted':
      return 'hr.tripsAdvance.statuses.submitted';
    case 'approved':
      return 'hr.tripsAdvance.statuses.approved';
    case 'rejected':
      return 'hr.tripsAdvance.statuses.rejected';
    case 'cancelled':
      return 'hr.tripsAdvance.statuses.cancelled';
  }
}

export function tripExpenseCategoryMessageKey(category: HrTripExpenseCategory): MessageKey {
  switch (category) {
    case 'transport':
      return 'hr.tripsAdvance.expenses.categories.transport';
    case 'lodging':
      return 'hr.tripsAdvance.expenses.categories.lodging';
    case 'meal':
      return 'hr.tripsAdvance.expenses.categories.meal';
    case 'client_hospitality':
      return 'hr.tripsAdvance.expenses.categories.client_hospitality';
    case 'other':
      return 'hr.tripsAdvance.expenses.categories.other';
  }
}
