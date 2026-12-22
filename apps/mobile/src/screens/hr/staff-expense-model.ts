// SPDX-License-Identifier: AGPL-3.0-only
// Pure TS models, BigInt decimal-string money helpers, 5-trigger cache purge helpers,
// receipt buffer wipe, single-location branch-picker hiding, @ludy/client input builders,
// error classifiers, and 100% deterministic Ly fallback checks for Stage 39B (issue #10653).

import type { LudyClient } from '@ludy/client';
import type { QueryClient } from '@tanstack/react-query';
import type { MessageKey } from '../../i18n.ts';
import { isPositiveMoney, type Locale } from '../approvals/format.ts';
import { readErrorCodeAndStatus } from '../approvals/model.ts';
import type { OrgRole } from '../conversations/model.ts';
import { formatHrMoney, resolveHrCurrency } from './currency.ts';
import {
  classifyHrActionError,
  hrFailureMessageKey,
  type HrActionFailureReason,
} from './model.ts';
import {
  HR_RECEIPT_OCR_MAX_BYTES,
  isValidCalendarDate,
  isValidYearMonth,
  type HrReceiptOcrAllowedMime,
} from './trips-advance-model.ts';

export type HrSelfStaffExpenseListResult = Awaited<
  ReturnType<LudyClient['hr']['self']['staffExpense']['list']>
>;
export type HrStaffExpenseView = HrSelfStaffExpenseListResult['items'][number];
export type HrStaffExpenseCategory = HrStaffExpenseView['category'];
export type HrStaffExpenseStatus = HrStaffExpenseView['status'];
export type HrStaffExpenseTotals = HrSelfStaffExpenseListResult['totals'];
export type HrStaffExpenseWorkLocationOption =
  HrSelfStaffExpenseListResult['workLocations'][number];
export type HrStaffExpensePolicyView = HrSelfStaffExpenseListResult['policies'][number];
export type HrStaffExpenseReceiptMeta = NonNullable<HrStaffExpenseView['receipt']>;
export type HrStaffExpenseDuplicateReason = HrStaffExpenseView['duplicateReasons'][number];
export type HrStaffExpenseSettlementMode = NonNullable<HrStaffExpenseView['settlementMode']>;

export type HrSelfStaffExpenseDuplicateCheckResult = Awaited<
  ReturnType<LudyClient['hr']['self']['staffExpense']['checkDuplicate']>
>;
export type HrStaffExpenseOcrAutofillResult = Awaited<
  ReturnType<LudyClient['hr']['self']['staffExpense']['ocrAutofill']>
>;
export type HrStaffExpenseOcrDraft = NonNullable<HrStaffExpenseOcrAutofillResult['draft']>;
export type HrStaffExpenseActionResult = Awaited<
  ReturnType<LudyClient['hr']['self']['staffExpense']['submit']>
>;

export type HrStaffExpenseListResult = Awaited<
  ReturnType<LudyClient['hr']['staffExpense']['list']>
>;
export type HrStaffExpenseBriefResult = Awaited<
  ReturnType<LudyClient['hr']['staffExpense']['brief']>
>;
export type HrStaffExpenseDeterministicCheck = HrStaffExpenseBriefResult['checks'][number];
export type HrStaffExpenseCheckCode = HrStaffExpenseDeterministicCheck['code'];
export type HrStaffExpenseBriefAiReason = HrStaffExpenseBriefResult['ai']['reason'];
export type HrStaffExpenseSettlePayrollResult = Awaited<
  ReturnType<LudyClient['hr']['staffExpense']['settlePayroll']>
>;
export type HrStaffExpenseSettleVoucherResult = Awaited<
  ReturnType<LudyClient['hr']['staffExpense']['settleVoucher']>
>;
export type HrStaffExpenseVoucherType = 'cash_payment' | 'bank_debit';

export const HR_SELF_STAFF_EXPENSES_QUERY_PREFIX = ['hr', 'self-staff-expenses'] as const;
export const HR_STAFF_EXPENSES_QUERY_PREFIX = ['hr', 'staff-expenses'] as const;

export const STAFF_EXPENSE_CACHE_PURGE_TRIGGERS = [
  'tab-leave',
  'app-background',
  'org-switch',
  'session-revoked',
  'not-linked',
] as const;
export type StaffExpenseCachePurgeTrigger = (typeof STAFF_EXPENSE_CACHE_PURGE_TRIGGERS)[number];

export const HR_STAFF_EXPENSE_CATEGORIES: readonly HrStaffExpenseCategory[] = [
  'transport_grab',
  'delivery_courier',
  'stationery_supplies',
  'client_hospitality',
  'branch_petty_cash',
  'utilities_other',
];

export const HR_STAFF_EXPENSE_STATUSES: readonly HrStaffExpenseStatus[] = [
  'draft',
  'submitted',
  'approved',
  'rejected',
  'cancelled',
];

export const HR_STAFF_EXPENSE_DEFAULT_VAT_THRESHOLD_VND = '200000';
export const HR_STAFF_EXPENSE_VENDOR_MAX = 200;
export const HR_STAFF_EXPENSE_INVOICE_MAX = 100;
export const HR_STAFF_EXPENSE_DESCRIPTION_MAX = 1000;
export const HR_STAFF_EXPENSE_DECISION_NOTE_MAX = 1000;
export const HR_STAFF_EXPENSE_RECEIPT_MAX_BYTES = HR_RECEIPT_OCR_MAX_BYTES;

const NUMERIC_16_2_RE = /^\d{1,16}(?:\.\d{1,2})?$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const RECEIPT_ALLOWED_MIMES: readonly HrReceiptOcrAllowedMime[] = [
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
];

export type StaffExpenseQueryClientPort = Pick<QueryClient, 'removeQueries'> &
  Partial<Pick<QueryClient, 'cancelQueries'>>;

export function hrSelfStaffExpensesScopeKey(
  serverUrl: string,
  orgSlug: string,
): readonly ['hr', 'self-staff-expenses', string, string] {
  return ['hr', 'self-staff-expenses', serverUrl, orgSlug] as const;
}

export function hrSelfStaffExpensesQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  status = '',
): readonly ['hr', 'self-staff-expenses', string, string, string, string] {
  return ['hr', 'self-staff-expenses', serverUrl, orgSlug, userId ?? '', status] as const;
}

export function hrStaffExpensesScopeKey(
  serverUrl: string,
  orgSlug: string,
): readonly ['hr', 'staff-expenses', string, string] {
  return ['hr', 'staff-expenses', serverUrl, orgSlug] as const;
}

export function hrStaffExpensesQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  mode: 'branch' | 'owner',
  status = '',
  workLocationId = '',
): readonly ['hr', 'staff-expenses', string, string, string, 'branch' | 'owner', string, string] {
  return [
    'hr',
    'staff-expenses',
    serverUrl,
    orgSlug,
    userId ?? '',
    mode,
    status,
    workLocationId,
  ] as const;
}

function purgeQueryPrefix(
  qc: StaffExpenseQueryClientPort,
  prefix: readonly string[],
): void {
  qc.removeQueries({ queryKey: prefix });
  void Promise.resolve(qc.cancelQueries?.({ queryKey: prefix }))
    .catch(() => undefined)
    .finally(() => {
      qc.removeQueries({ queryKey: prefix });
    });
}

/**
 * Immediately cancels in-flight self staff-expense queries and removes cached data.
 * Safe to invoke on all 5 purge triggers: tab leave, AppState inactive/background,
 * org switch, session lock/revocation, and not-linked revocation.
 */
export function purgeSelfStaffExpenseQueries(qc: StaffExpenseQueryClientPort): void {
  purgeQueryPrefix(qc, HR_SELF_STAFF_EXPENSES_QUERY_PREFIX);
}

/**
 * Immediately cancels in-flight manager/owner staff-expense approval queries and removes cached data.
 */
export function purgeStaffExpenseApprovalQueries(qc: StaffExpenseQueryClientPort): void {
  purgeQueryPrefix(qc, HR_STAFF_EXPENSES_QUERY_PREFIX);
}

/**
 * Purges self and (optionally) approval staff-expense queries across the 5 lifecycle triggers.
 * When `trigger === 'not-linked'`, self-service staff-expense queries are always purged while
 * unlinked manager/owner approval caches can optionally be preserved via `includeApproval`.
 */
export function purgeStaffExpenseQueriesForTrigger(
  qc: StaffExpenseQueryClientPort,
  trigger: StaffExpenseCachePurgeTrigger,
  options?: {
    includeApproval?: boolean;
    receiptBytes?: Uint8Array | null;
  },
): void {
  wipeReceiptBytesBuffer(options?.receiptBytes);
  purgeSelfStaffExpenseQueries(qc);
  const shouldPurgeApproval = options?.includeApproval ?? trigger !== 'not-linked';
  if (shouldPurgeApproval) {
    purgeStaffExpenseApprovalQueries(qc);
  }
}

/**
 * Zeroes an in-memory receipt capture byte array after OCR, submit, purge, or unmount.
 */
export function wipeReceiptBytesBuffer(bytes: Uint8Array | null | undefined): void {
  if (!bytes || bytes.byteLength === 0) return;
  bytes.fill(0);
}

export function canOwnerSettleStaffExpense(role: OrgRole): boolean {
  return role === 'owner' || role === 'admin';
}

/**
 * Auto-hides the optional branch picker for one-person companies and single-location SMEs
 * whenever `workLocations.length === 0`.
 */
export function shouldShowBranchPicker(
  workLocations: readonly HrStaffExpenseWorkLocationOption[] | null | undefined,
): boolean {
  return Array.isArray(workLocations) && workLocations.length > 0;
}

/**
 * Parses a canonical non-negative decimal string (`^\d{1,16}(\.\d{1,2})?$`) into exact BigInt
 * minor units (x100) without ever converting through JS floating-point `number`.
 */
export function parseMoneyToMinorUnits(raw: string | null | undefined): bigint | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!NUMERIC_16_2_RE.test(trimmed)) return null;
  const [intPart = '0', rawFrac = ''] = trimmed.split('.');
  const paddedFrac = `${rawFrac}00`.slice(0, 2);
  return BigInt(intPart) * 100n + BigInt(paddedFrac);
}

export function compareDecimalStrings(
  a: string | null | undefined,
  b: string | null | undefined,
): -1 | 0 | 1 | null {
  const left = parseMoneyToMinorUnits(a);
  const right = parseMoneyToMinorUnits(b);
  if (left === null || right === null) return null;
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/**
 * Normalizes a positive VND/decimal string strictly according to locale (`.` thousands in `vi`,
 * `,` thousands in `en`) up to 16 integer digits and 2 fractional digits with zero JS float math.
 */
export function normalizeStaffExpenseMoneyInput(
  raw: string | null | undefined,
  locale: Locale = 'vi',
): { ok: true; value: string } | { ok: false } {
  if (raw === null || raw === undefined) return { ok: false };
  const stripped = raw.replace(/\s+/g, '').replace(/[₫đ]/gi, '').trim();
  if (!stripped) return { ok: false };
  if (!/^\d[\d.,]*$/.test(stripped) || /[.,]{2,}/.test(stripped) || /[.,]$/.test(stripped)) {
    return { ok: false };
  }

  const groupSep = locale === 'vi' ? '.' : ',';
  const decimalSep = locale === 'vi' ? ',' : '.';
  const decParts = stripped.split(decimalSep);
  if (decParts.length > 2) return { ok: false };

  const intSegment = decParts[0] ?? '';
  const fracSegment = decParts.length === 2 ? (decParts[1] ?? '') : '';
  if (!intSegment) return { ok: false };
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
    if (
      !validHead ||
      !groups.slice(1).every((part) => part.length === 3 && /^\d{3}$/.test(part))
    ) {
      return { ok: false };
    }
    plainInt = groups.join('');
  } else {
    if (!/^\d+$/.test(intSegment)) return { ok: false };
    plainInt = intSegment;
  }

  const normalizedInt = plainInt.replace(/^0+(?=\d)/, '') || '0';
  const normalizedFrac = fracSegment.replace(/0+$/, '');
  const finalValue = normalizedFrac ? `${normalizedInt}.${normalizedFrac}` : normalizedInt;
  if (!NUMERIC_16_2_RE.test(finalValue) || !isPositiveMoney(finalValue)) {
    return { ok: false };
  }
  return { ok: true, value: finalValue };
}

export function resolveEffectivePolicyForClaim(
  policies: readonly HrStaffExpensePolicyView[] | null | undefined,
  category: HrStaffExpenseCategory,
  workLocationId?: string | null,
): HrStaffExpensePolicyView | null {
  if (!policies || policies.length === 0) return null;
  const cleanLocationId = workLocationId?.trim() || null;
  if (cleanLocationId) {
    const branchMatch = policies.find(
      (p) => p.active && p.category === category && p.workLocationId === cleanLocationId,
    );
    if (branchMatch) return branchMatch;
  }
  return (
    policies.find((p) => p.active && p.category === category && p.workLocationId === null) ?? null
  );
}

export function isMissingVatInvoiceRisk(params: {
  amount: string;
  hasVatInvoice: boolean;
  vatThresholdVnd?: string | null;
  locale?: Locale;
}): boolean {
  if (params.hasVatInvoice) return false;
  const normalized = normalizeStaffExpenseMoneyInput(params.amount, params.locale ?? 'vi');
  if (!normalized.ok) return false;
  const threshold = params.vatThresholdVnd?.trim() || HR_STAFF_EXPENSE_DEFAULT_VAT_THRESHOLD_VND;
  const cmp = compareDecimalStrings(normalized.value, threshold);
  return cmp !== null && cmp >= 0;
}

export type StaffExpenseFailureReason =
  | HrActionFailureReason
  | 'invalid-expense-date'
  | 'invalid-amount'
  | 'invalid-vendor'
  | 'invalid-invoice'
  | 'invalid-description'
  | 'invalid-note'
  | 'receipt-required'
  | 'receipt-empty'
  | 'receipt-too-large'
  | 'receipt-unsupported-type'
  | 'receipt-invalid-source'
  | 'receipt-read-failed'
  | 'exceeds-branch-cap'
  | 'branch-forbidden'
  | 'already-settled'
  | 'finance-unavailable'
  | 'payroll-not-synced'
  | 'invalid-state'
  | 'rate-limited';

export function classifyStaffExpenseError(error: unknown): {
  reason: StaffExpenseFailureReason;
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
    base.reason === 'employee-ended'
  ) {
    return base;
  }

  switch (code) {
    case 'HR_EMPLOYEE_ERASED':
    case 'HR_STAFF_EXPENSE_EMPLOYEE_INACTIVE':
      return { reason: 'employee-ended', code, status, message };
    case 'HR_STAFF_EXPENSE_EXCEEDS_BRANCH_CAP':
      return { reason: 'exceeds-branch-cap', code, status, message };
    case 'HR_STAFF_EXPENSE_BRANCH_FORBIDDEN':
      return { reason: 'branch-forbidden', code, status, message };
    case 'HR_STAFF_EXPENSE_NOT_FOUND':
    case 'HR_STAFF_EXPENSE_POLICY_NOT_FOUND':
      return { reason: 'not-found', code, status, message };
    case 'HR_STAFF_EXPENSE_INVALID_STATE':
      return { reason: 'invalid-state', code, status, message };
    case 'HR_STAFF_EXPENSE_RECEIPT_REQUIRED':
      return { reason: 'receipt-required', code, status, message };
    case 'HR_STAFF_EXPENSE_ALREADY_SETTLED':
      return { reason: 'already-settled', code, status, message };
    case 'HR_STAFF_EXPENSE_FINANCE_UNAVAILABLE':
      return { reason: 'finance-unavailable', code, status, message };
    case 'HR_STAFF_EXPENSE_PAYROLL_NOT_SYNCED':
      return { reason: 'payroll-not-synced', code, status, message };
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

export function staffExpenseFailureMessageKey(reason: StaffExpenseFailureReason): MessageKey {
  switch (reason) {
    case 'employee-ended':
      return 'hr.staffExpenses.employeeEnded';
    case 'invalid-expense-date':
      return 'hr.staffExpenses.error.invalidExpenseDate';
    case 'invalid-amount':
      return 'hr.staffExpenses.error.invalidAmount';
    case 'invalid-vendor':
      return 'hr.staffExpenses.error.invalidVendor';
    case 'invalid-invoice':
      return 'hr.staffExpenses.error.invalidInvoice';
    case 'invalid-description':
      return 'hr.staffExpenses.error.invalidDescription';
    case 'invalid-note':
      return 'hr.staffExpenses.error.invalidNote';
    case 'receipt-required':
      return 'hr.staffExpenses.error.receiptRequired';
    case 'receipt-empty':
      return 'hr.staffExpenses.error.receiptEmpty';
    case 'receipt-too-large':
      return 'hr.staffExpenses.error.receiptTooLarge';
    case 'receipt-unsupported-type':
      return 'hr.staffExpenses.error.receiptUnsupportedType';
    case 'receipt-invalid-source':
      return 'hr.staffExpenses.error.receiptInvalidSource';
    case 'receipt-read-failed':
      return 'hr.staffExpenses.error.receiptReadFailed';
    case 'exceeds-branch-cap':
      return 'hr.staffExpenses.error.exceedsBranchCap';
    case 'branch-forbidden':
      return 'hr.staffExpenses.error.branchForbidden';
    case 'already-settled':
      return 'hr.staffExpenses.error.alreadySettled';
    case 'finance-unavailable':
      return 'hr.staffExpenses.error.financeUnavailable';
    case 'payroll-not-synced':
      return 'hr.staffExpenses.error.payrollNotSynced';
    case 'invalid-state':
      return 'hr.staffExpenses.error.invalidState';
    case 'rate-limited':
      return 'hr.staffExpenses.error.rateLimited';
    default:
      return hrFailureMessageKey(reason);
  }
}

function cleanOptionalText(
  raw: string | null | undefined,
  maxLen: number,
): { ok: true; value: string | undefined } | { ok: false } {
  if (raw === null || raw === undefined) return { ok: true, value: undefined };
  if (raw.includes('\u0000')) return { ok: false };
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { ok: true, value: undefined };
  if (trimmed.length > maxLen) return { ok: false };
  return { ok: true, value: trimmed };
}

function sanitizeReceiptMeta(
  receipt: HrStaffExpenseReceiptMeta | null | undefined,
): HrStaffExpenseReceiptMeta | undefined {
  if (!receipt) return undefined;
  const rawFilename = typeof receipt.filename === 'string' ? receipt.filename : '';
  const filename = rawFilename.replace(/\p{Cc}/gu, '').trim().slice(0, 255);
  if (!filename) return undefined;
  if (!RECEIPT_ALLOWED_MIMES.includes(receipt.mimeType)) return undefined;
  if (
    !Number.isInteger(receipt.sizeBytes) ||
    receipt.sizeBytes < 1 ||
    receipt.sizeBytes > HR_STAFF_EXPENSE_RECEIPT_MAX_BYTES
  ) {
    return undefined;
  }
  const sha = typeof receipt.sha256 === 'string' ? receipt.sha256.trim().toLowerCase() : '';
  if (!SHA256_HEX_RE.test(sha)) return undefined;
  return {
    filename,
    mimeType: receipt.mimeType,
    sizeBytes: receipt.sizeBytes,
    sha256: sha,
  };
}

export interface StaffExpenseDraft {
  category: HrStaffExpenseCategory;
  expenseOn: string;
  amount: string;
  workLocationId?: string | null;
  vendorName?: string | null;
  invoiceNumber?: string | null;
  hasVatInvoice?: boolean;
  description?: string | null;
  receipt?: HrStaffExpenseReceiptMeta | null;
  ocrSuggested?: boolean;
  saveAsDraft?: boolean;
}

export function buildSelfStaffExpenseListInput(input?: {
  status?: HrStaffExpenseStatus;
  category?: HrStaffExpenseCategory;
  workLocationId?: string | null;
  limit?: number;
}): Parameters<LudyClient['hr']['self']['staffExpense']['list']>[0] {
  const limit =
    typeof input?.limit === 'number' && Number.isInteger(input.limit)
      ? Math.max(1, Math.min(200, input.limit))
      : 100;
  const workLocationId = input?.workLocationId?.trim();
  return {
    ...(input?.status ? { status: input.status } : {}),
    ...(input?.category ? { category: input.category } : {}),
    ...(workLocationId ? { workLocationId } : {}),
    limit,
  };
}

export function buildSelfStaffExpenseDuplicateCheckInput(params: {
  expenseOn: string;
  amount: string;
  vendorName?: string | null;
  invoiceNumber?: string | null;
  receiptSha256?: string | null;
  excludeClaimId?: string | null;
  locale?: Locale;
}):
  | {
      ok: true;
      payload: Parameters<LudyClient['hr']['self']['staffExpense']['checkDuplicate']>[0];
    }
  | {
      ok: false;
      reason: 'invalid-expense-date' | 'invalid-amount' | 'invalid-vendor' | 'invalid-invoice';
    } {
  const expenseOn = params.expenseOn.trim();
  if (!isValidCalendarDate(expenseOn)) {
    return { ok: false, reason: 'invalid-expense-date' };
  }
  const amount = normalizeStaffExpenseMoneyInput(params.amount, params.locale ?? 'vi');
  if (!amount.ok) {
    return { ok: false, reason: 'invalid-amount' };
  }
  const vendor = cleanOptionalText(params.vendorName, HR_STAFF_EXPENSE_VENDOR_MAX);
  if (!vendor.ok) {
    return { ok: false, reason: 'invalid-vendor' };
  }
  const invoice = cleanOptionalText(params.invoiceNumber, HR_STAFF_EXPENSE_INVOICE_MAX);
  if (!invoice.ok) {
    return { ok: false, reason: 'invalid-invoice' };
  }
  const sha = params.receiptSha256?.trim().toLowerCase() ?? '';
  const excludeClaimId = params.excludeClaimId?.trim();
  return {
    ok: true,
    payload: {
      expenseOn,
      amount: amount.value,
      ...(vendor.value ? { vendorName: vendor.value } : {}),
      ...(invoice.value ? { invoiceNumber: invoice.value } : {}),
      ...(SHA256_HEX_RE.test(sha) ? { receiptSha256: sha } : {}),
      ...(excludeClaimId ? { excludeClaimId } : {}),
    },
  };
}

export function buildSelfStaffExpenseDuplicateTupleKey(params: {
  expenseOn: string;
  amount: string;
  vendorName?: string | null;
  invoiceNumber?: string | null;
  receiptSha256?: string | null;
  excludeClaimId?: string | null;
  locale?: Locale;
}): string {
  const amount = normalizeStaffExpenseMoneyInput(params.amount, params.locale ?? 'vi');
  const normAmount = amount.ok ? amount.value : params.amount.trim();
  const vendor = (params.vendorName ?? '').trim().toLowerCase();
  const invoice = (params.invoiceNumber ?? '').trim().toLowerCase();
  const sha = (params.receiptSha256 ?? '').trim().toLowerCase();
  const exclude = (params.excludeClaimId ?? '').trim();
  return `${params.expenseOn.trim()}|${normAmount}|${vendor}|${invoice}|${sha}|${exclude}`;
}

export function buildSelfStaffExpenseSubmitInput(
  draft: StaffExpenseDraft,
  locale: Locale = 'vi',
):
  | { ok: true; payload: Parameters<LudyClient['hr']['self']['staffExpense']['submit']>[0] }
  | {
      ok: false;
      reason:
        | 'invalid-expense-date'
        | 'invalid-amount'
        | 'invalid-vendor'
        | 'invalid-invoice'
        | 'invalid-description';
    } {
  const expenseOn = draft.expenseOn.trim();
  if (!isValidCalendarDate(expenseOn)) {
    return { ok: false, reason: 'invalid-expense-date' };
  }
  const amount = normalizeStaffExpenseMoneyInput(draft.amount, locale);
  if (!amount.ok) {
    return { ok: false, reason: 'invalid-amount' };
  }
  const vendor = cleanOptionalText(draft.vendorName, HR_STAFF_EXPENSE_VENDOR_MAX);
  if (!vendor.ok) return { ok: false, reason: 'invalid-vendor' };
  const invoice = cleanOptionalText(draft.invoiceNumber, HR_STAFF_EXPENSE_INVOICE_MAX);
  if (!invoice.ok) return { ok: false, reason: 'invalid-invoice' };
  const description = cleanOptionalText(draft.description, HR_STAFF_EXPENSE_DESCRIPTION_MAX);
  if (!description.ok) return { ok: false, reason: 'invalid-description' };

  const workLocationId = draft.workLocationId?.trim() || null;
  const receipt = sanitizeReceiptMeta(draft.receipt);

  return {
    ok: true,
    payload: {
      category: draft.category,
      expenseOn,
      amount: amount.value,
      ...(draft.workLocationId !== undefined ? { workLocationId } : {}),
      ...(vendor.value ? { vendorName: vendor.value } : {}),
      ...(invoice.value ? { invoiceNumber: invoice.value } : {}),
      hasVatInvoice: draft.hasVatInvoice ?? false,
      ...(description.value ? { description: description.value } : {}),
      ...(receipt ? { receipt } : {}),
      ocrSuggested: draft.ocrSuggested ?? false,
      saveAsDraft: draft.saveAsDraft ?? false,
    },
  };
}

export function buildSelfStaffExpenseUpdateDraftInput(
  params: {
    claimId: string;
    category: HrStaffExpenseCategory;
    expenseOn: string;
    amount: string;
    workLocationId?: string | null;
    vendorName?: string | null;
    invoiceNumber?: string | null;
    hasVatInvoice: boolean;
    description?: string | null;
    receipt?: HrStaffExpenseReceiptMeta | null;
    ocrSuggested?: boolean;
  },
  locale: Locale = 'vi',
):
  | { ok: true; payload: Parameters<LudyClient['hr']['self']['staffExpense']['updateDraft']>[0] }
  | {
      ok: false;
      reason:
        | 'not-found'
        | 'invalid-expense-date'
        | 'invalid-amount'
        | 'invalid-vendor'
        | 'invalid-invoice'
        | 'invalid-description';
    } {
  const claimId = params.claimId.trim();
  if (!claimId) return { ok: false, reason: 'not-found' };
  const expenseOn = params.expenseOn.trim();
  if (!isValidCalendarDate(expenseOn)) {
    return { ok: false, reason: 'invalid-expense-date' };
  }
  const amount = normalizeStaffExpenseMoneyInput(params.amount, locale);
  if (!amount.ok) {
    return { ok: false, reason: 'invalid-amount' };
  }
  const vendor = cleanOptionalText(params.vendorName, HR_STAFF_EXPENSE_VENDOR_MAX);
  if (!vendor.ok) return { ok: false, reason: 'invalid-vendor' };
  const invoice = cleanOptionalText(params.invoiceNumber, HR_STAFF_EXPENSE_INVOICE_MAX);
  if (!invoice.ok) return { ok: false, reason: 'invalid-invoice' };
  const description = cleanOptionalText(params.description, HR_STAFF_EXPENSE_DESCRIPTION_MAX);
  if (!description.ok) return { ok: false, reason: 'invalid-description' };

  const hasWorkLocationUpdate = params.workLocationId !== undefined;
  const workLocationId =
    params.workLocationId === null ? null : params.workLocationId?.trim() || null;
  const receipt = params.receipt === null ? null : (sanitizeReceiptMeta(params.receipt) ?? null);

  return {
    ok: true,
    payload: {
      claimId,
      category: params.category,
      expenseOn,
      amount: amount.value,
      ...(hasWorkLocationUpdate ? { workLocationId } : {}),
      vendorName: vendor.value ?? null,
      invoiceNumber: invoice.value ?? null,
      hasVatInvoice: params.hasVatInvoice,
      description: description.value ?? null,
      receipt,
      ...(params.ocrSuggested !== undefined ? { ocrSuggested: params.ocrSuggested } : {}),
    },
  };
}

export function buildStaffExpenseRefInput(
  claimId: string,
): Parameters<LudyClient['hr']['self']['staffExpense']['cancel']>[0] {
  return { claimId: claimId.trim() };
}

export function buildStaffExpenseApprovalListInput(input?: {
  legalEntityId?: string | null;
  workLocationId?: string | null;
  category?: HrStaffExpenseCategory;
  status?: HrStaffExpenseStatus;
  month?: string | null;
  limit?: number;
}): Parameters<LudyClient['hr']['staffExpense']['list']>[0] {
  const limit =
    typeof input?.limit === 'number' && Number.isInteger(input.limit)
      ? Math.max(1, Math.min(200, input.limit))
      : 100;
  const legalEntityId = input?.legalEntityId?.trim();
  const workLocationId = input?.workLocationId?.trim();
  const month = input?.month?.trim();
  return {
    ...(legalEntityId ? { legalEntityId } : {}),
    ...(workLocationId ? { workLocationId } : {}),
    ...(input?.category ? { category: input.category } : {}),
    ...(input?.status ? { status: input.status } : {}),
    ...(month && isValidYearMonth(month) ? { month } : {}),
    limit,
  };
}

export function buildStaffExpenseDecisionInput(
  claimId: string,
  note?: string | null,
):
  | { ok: true; payload: Parameters<LudyClient['hr']['staffExpense']['approve']>[0] }
  | { ok: false; reason: 'not-found' | 'invalid-note' } {
  const cleanId = claimId.trim();
  if (!cleanId) return { ok: false, reason: 'not-found' };
  const cleaned = cleanOptionalText(note, HR_STAFF_EXPENSE_DECISION_NOTE_MAX);
  if (!cleaned.ok) return { ok: false, reason: 'invalid-note' };
  return {
    ok: true,
    payload: {
      claimId: cleanId,
      ...(cleaned.value ? { note: cleaned.value } : {}),
    },
  };
}

export function buildStaffExpenseBriefInput(params: {
  legalEntityId?: string | null;
  workLocationId?: string | null;
  month?: string | null;
  lang: Locale;
}): Parameters<LudyClient['hr']['staffExpense']['brief']>[0] {
  const legalEntityId = params.legalEntityId?.trim();
  const workLocationId = params.workLocationId?.trim();
  const month = params.month?.trim();
  return {
    ...(legalEntityId ? { legalEntityId } : {}),
    ...(workLocationId ? { workLocationId } : {}),
    ...(month && isValidYearMonth(month) ? { month } : {}),
    lang: params.lang === 'en' ? 'en' : 'vi',
  };
}

export function buildStaffExpenseSettlePayrollInput(
  claimId: string,
  settlementMonth?: string | null,
):
  | { ok: true; payload: Parameters<LudyClient['hr']['staffExpense']['settlePayroll']>[0] }
  | { ok: false; reason: 'not-found' } {
  const cleanId = claimId.trim();
  if (!cleanId) return { ok: false, reason: 'not-found' };
  const month = settlementMonth?.trim();
  return {
    ok: true,
    payload: {
      claimId: cleanId,
      ...(month && isValidYearMonth(month) ? { settlementMonth: month } : {}),
    },
  };
}

export function buildStaffExpenseSettleVoucherInput(
  claimId: string,
  voucherType: HrStaffExpenseVoucherType = 'bank_debit',
):
  | { ok: true; payload: Parameters<LudyClient['hr']['staffExpense']['settleVoucher']>[0] }
  | { ok: false; reason: 'not-found' } {
  const cleanId = claimId.trim();
  if (!cleanId) return { ok: false, reason: 'not-found' };
  return {
    ok: true,
    payload: {
      claimId: cleanId,
      voucherType,
    },
  };
}

/**
 * Computes deterministic Ly risk badges (`llmCost: 0`) strictly from claim data for 100% AI-off parity.
 */
export function buildDeterministicStaffExpenseChecks(
  claims: readonly HrStaffExpenseView[],
  softCapAlertCount?: number,
): HrStaffExpenseDeterministicCheck[] {
  const activeClaims = claims.filter((c) => c.status !== 'cancelled' && c.status !== 'rejected');
  const duplicateCount = activeClaims.filter((c) => c.duplicateWarning).length;
  const missingVatCount = activeClaims.filter((c) => c.missingVatInvoiceWarning).length;
  const checks: HrStaffExpenseDeterministicCheck[] = [
    {
      code: 'duplicate_receipt',
      severity: duplicateCount > 0 ? 'warn' : 'info',
      count: duplicateCount,
      llmCost: 0,
      summaryVi:
        duplicateCount > 0
          ? `Có ${duplicateCount} khoản chi có dấu hiệu trùng biên lai hoặc hóa đơn.`
          : 'Không phát hiện khoản chi trùng chứng từ.',
      summaryEn:
        duplicateCount > 0
          ? `${duplicateCount} claim(s) flagged with duplicate receipt or invoice warnings.`
          : 'No duplicate receipt warnings detected.',
    },
  ];
  if (typeof softCapAlertCount === 'number' && Number.isFinite(softCapAlertCount)) {
    const safeSoftCapCount = Math.max(0, Math.trunc(softCapAlertCount));
    checks.push({
      code: 'monthly_soft_cap_alert',
      severity: safeSoftCapCount > 0 ? 'warn' : 'info',
      count: safeSoftCapCount,
      llmCost: 0,
      summaryVi:
        safeSoftCapCount > 0
          ? `Có ${safeSoftCapCount} danh mục/chi nhánh tiệm cận hoặc vượt hạn mức tháng.`
          : 'Chưa ghi nhận cảnh báo vượt hạn mức tháng.',
      summaryEn:
        safeSoftCapCount > 0
          ? `${safeSoftCapCount} category or branch soft-cap alert(s) triggered.`
          : 'No monthly soft-cap alerts triggered.',
    });
  }
  checks.push({
    code: 'missing_vat_invoice',
    severity: missingVatCount > 0 ? 'warn' : 'info',
    count: missingVatCount,
    llmCost: 0,
    summaryVi:
      missingVatCount > 0
        ? `Có ${missingVatCount} khoản chi vượt ngưỡng chưa đánh dấu hóa đơn VAT.`
        : 'Tất cả khoản chi trên ngưỡng đã có hóa đơn VAT.',
    summaryEn:
      missingVatCount > 0
        ? `${missingVatCount} claim(s) above threshold are missing a VAT invoice.`
        : 'No missing VAT invoice warnings.',
  });
  return checks;
}

/**
 * 100% deterministic fallback brief when AI is off, over budget, rate-limited, or unavailable.
 */
function formatMinorUnitsToDecimal(minor: bigint): string {
  const safe = minor < 0n ? 0n : minor;
  const intPart = safe / 100n;
  const fracPart = safe % 100n;
  if (fracPart === 0n) return intPart.toString();
  const fracStr = fracPart.toString().padStart(2, '0').replace(/0+$/, '');
  return `${intPart.toString()}.${fracStr}`;
}

/**
 * Filters claims to the requested `YYYY-MM` period and sums status totals using exact BigInt
 * minor units (zero JS floating-point math) for deterministic offline/AI-off fallback briefs.
 */
export function summarizeStaffExpensesForMonth(
  claims: readonly HrStaffExpenseView[],
  month: string,
): { claims: HrStaffExpenseView[]; totals: HrStaffExpenseTotals } {
  const prefix = `${month}-`;
  const monthClaims = claims.filter((c) => c.expenseOn.startsWith(prefix));
  let draftMinor = 0n;
  let submittedMinor = 0n;
  let approvedMinor = 0n;
  let rejectedMinor = 0n;
  for (const claim of monthClaims) {
    const amountMinor = parseMoneyToMinorUnits(claim.amount);
    if (amountMinor === null) continue;
    if (claim.status === 'draft') draftMinor += amountMinor;
    else if (claim.status === 'submitted') submittedMinor += amountMinor;
    else if (claim.status === 'approved') approvedMinor += amountMinor;
    else if (claim.status === 'rejected') rejectedMinor += amountMinor;
  }
  return {
    claims: monthClaims,
    totals: {
      draftTotal: formatMinorUnitsToDecimal(draftMinor),
      submittedTotal: formatMinorUnitsToDecimal(submittedMinor),
      approvedTotal: formatMinorUnitsToDecimal(approvedMinor),
      rejectedTotal: formatMinorUnitsToDecimal(rejectedMinor),
    },
  };
}

export function formatStaffExpenseMoney(
  raw: string | null | undefined,
  locale: Locale = 'vi',
  currency = 'VND',
): string {
  return formatHrMoney(raw, currency, locale);
}

export function buildDeterministicStaffExpenseBrief(params: {
  legalEntityId: string;
  month: string;
  scope: 'org' | 'branch';
  claims: readonly HrStaffExpenseView[];
  totals: HrStaffExpenseTotals;
  locale: Locale;
  currency?: string | null;
  reason?: Exclude<HrStaffExpenseBriefAiReason, 'ok'>;
}): HrStaffExpenseBriefResult {
  const checks = buildDeterministicStaffExpenseChecks(params.claims);
  const vi = params.locale === 'vi';
  const currency = resolveHrCurrency(params.currency);
  const submittedCount = params.claims.filter((c) => c.status === 'submitted').length;
  const approvedCount = params.claims.filter((c) => c.status === 'approved').length;
  const escalatedCount = params.claims.filter(
    (c) => c.status === 'submitted' && c.exceedsBranchCap,
  ).length;
  const submittedAmt = formatStaffExpenseMoney(
    params.totals.submittedTotal,
    params.locale,
    currency,
  );
  const approvedAmt = formatStaffExpenseMoney(
    params.totals.approvedTotal,
    params.locale,
    currency,
  );

  const summary = vi
    ? `Kỳ ${params.month}: ${submittedCount} khoản chờ duyệt (${submittedAmt}) và ${approvedCount} khoản đã duyệt (${approvedAmt}).`
    : `Period ${params.month}: ${submittedCount} submitted claim(s) (${submittedAmt}) and ${approvedCount} approved (${approvedAmt}).`;

  const highlights: string[] = [];
  for (const check of checks) {
    if (check.count > 0) {
      highlights.push(vi ? check.summaryVi : check.summaryEn);
    }
  }
  if (escalatedCount > 0) {
    highlights.push(
      vi
        ? `${escalatedCount} khoản chi vượt hạn mức duyệt chi nhánh cần Chủ sở hữu hoặc Quản trị viên xem xét.`
        : `${escalatedCount} claim(s) exceed the branch approval cap and require Owner or Admin review.`,
    );
  }

  const nextActions: string[] = [];
  if (submittedCount > 0) {
    nextActions.push(
      vi
        ? 'Kiểm tra các khoản chi có cảnh báo trùng hoặc thiếu hóa đơn VAT trước khi bấm duyệt.'
        : 'Review claims with duplicate or missing VAT warnings before approving.',
    );
  }

  return {
    legalEntityId: params.legalEntityId,
    month: params.month,
    scope: params.scope,
    checks,
    summary,
    highlights,
    nextActions,
    ai: {
      ok: false,
      reason: params.reason ?? 'off',
    },
    tainted: true,
    humanApprovalRequired: true,
  };
}

export function staffExpenseCategoryMessageKey(category: HrStaffExpenseCategory): MessageKey {
  switch (category) {
    case 'transport_grab':
      return 'hr.staffExpenses.categories.transport_grab';
    case 'delivery_courier':
      return 'hr.staffExpenses.categories.delivery_courier';
    case 'stationery_supplies':
      return 'hr.staffExpenses.categories.stationery_supplies';
    case 'client_hospitality':
      return 'hr.staffExpenses.categories.client_hospitality';
    case 'branch_petty_cash':
      return 'hr.staffExpenses.categories.branch_petty_cash';
    case 'utilities_other':
      return 'hr.staffExpenses.categories.utilities_other';
  }
}

export function staffExpenseStatusMessageKey(status: HrStaffExpenseStatus): MessageKey {
  switch (status) {
    case 'draft':
      return 'hr.staffExpenses.statuses.draft';
    case 'submitted':
      return 'hr.staffExpenses.statuses.submitted';
    case 'approved':
      return 'hr.staffExpenses.statuses.approved';
    case 'rejected':
      return 'hr.staffExpenses.statuses.rejected';
    case 'cancelled':
      return 'hr.staffExpenses.statuses.cancelled';
  }
}

export function staffExpenseStatusBadgeTone(
  status: HrStaffExpenseStatus,
): 'info' | 'warn' | 'success' | 'danger' {
  switch (status) {
    case 'approved':
      return 'success';
    case 'rejected':
      return 'danger';
    case 'submitted':
      return 'warn';
    default:
      return 'info';
  }
}

export function staffExpenseDuplicateReasonMessageKey(
  reason: HrStaffExpenseDuplicateReason,
): MessageKey {
  switch (reason) {
    case 'receipt_sha256':
      return 'hr.staffExpenses.form.duplicateReason.receipt_sha256';
    case 'vendor_tuple':
      return 'hr.staffExpenses.form.duplicateReason.vendor_tuple';
    default:
      return 'hr.staffExpenses.form.duplicateReason.invoice_tuple';
  }
}

export function staffExpenseCheckCodeMessageKey(code: HrStaffExpenseCheckCode): MessageKey {
  switch (code) {
    case 'duplicate_receipt':
      return 'hr.staffExpenses.ly.check.duplicate_receipt';
    case 'monthly_soft_cap_alert':
      return 'hr.staffExpenses.ly.check.monthly_soft_cap_alert';
    case 'missing_vat_invoice':
      return 'hr.staffExpenses.ly.check.missing_vat_invoice';
  }
}

export function staffExpenseSettlementModeMessageKey(
  mode: HrStaffExpenseSettlementMode,
): MessageKey {
  return mode === 'finance_voucher'
    ? 'hr.staffExpenses.list.settlementModes.finance_voucher'
    : 'hr.staffExpenses.list.settlementModes.payroll_reimbursement';
}

export function staffExpenseBriefAiReasonMessageKey(
  reason: HrStaffExpenseBriefAiReason,
): MessageKey {
  switch (reason) {
    case 'ok':
      return 'hr.staffExpenses.ly.aiState.ok';
    case 'off':
      return 'hr.staffExpenses.ly.aiState.off';
    case 'budget':
      return 'hr.staffExpenses.ly.aiState.budget';
    case 'rate_limited':
      return 'hr.staffExpenses.ly.aiState.rate_limited';
    case 'refused':
      return 'hr.staffExpenses.ly.aiState.refused';
    case 'unavailable':
      return 'hr.staffExpenses.ly.aiState.unavailable';
  }
}

export function staffExpenseOcrAiReasonMessageKey(
  reason: HrStaffExpenseOcrDraft['ai']['reason'],
): MessageKey | null {
  switch (reason) {
    case 'off':
      return 'hr.staffExpenses.ocr.aiState.off';
    case 'budget':
      return 'hr.staffExpenses.ocr.aiState.budget';
    case 'rate_limited':
      return 'hr.staffExpenses.ocr.aiState.rate_limited';
    case 'no_text':
      return 'hr.staffExpenses.ocr.aiState.no_text';
    case 'refused':
      return 'hr.staffExpenses.ocr.aiState.refused';
    case 'unavailable':
      return 'hr.staffExpenses.ocr.aiState.unavailable';
    default:
      return null;
  }
}
