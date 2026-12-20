// SPDX-License-Identifier: AGPL-3.0-only
// Pure TS models, biometric gate wrapper, memory-only cache-purge helper, error classification,
// decimal-string money formatters, and VietQR filtering/share builders for Mobile Payroll Close Hub
// and Micro-SME VietQR Payout (issue #9664).

import type { LudyClient } from '@ludy/client';
import type { QueryClient } from '@tanstack/react-query';
import type { MessageKey } from '../../i18n.ts';
import { formatMoney, isPositiveMoney, isZeroMoney, type Locale } from '../approvals/format.ts';
import { readErrorCodeAndStatus } from '../approvals/model.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  canAccessHrSelfService,
  classifyHrActionError,
  formatDecimalString,
  hrFailureMessageKey,
  type HrActionFailureReason,
} from './model.ts';
import { createPayslipGate } from './payslip-gate.ts';

export type HrPayrollRunListResult = Awaited<
  ReturnType<LudyClient['hr']['payroll']['runs']['list']>
>;
export type HrPayrollRunSummary = HrPayrollRunListResult[number];

export type HrPayrollCloseHubResult = Awaited<
  ReturnType<LudyClient['hr']['payroll']['closeHub']['read']>
>;
export type HrPayrollCloseOverallStatus = HrPayrollCloseHubResult['overallStatus'];
export type HrPayrollCloseStep = HrPayrollCloseHubResult['steps'][number];
export type HrPayrollCloseStepStatus = HrPayrollCloseStep['status'];
export type HrPayrollCloseRunState = HrPayrollCloseHubResult['gates']['runApproval']['runState'];
export type HrPayrollCloseGlStatus = HrPayrollCloseHubResult['gates']['glReconcile']['status'];
export type HrPayrollCloseBhxhStatus = HrPayrollCloseHubResult['gates']['bhxhC12']['status'];
export type HrPayrollClosePaymentVoucherStatus =
  HrPayrollCloseHubResult['gates']['disbursementBank']['paymentVoucherStatus'];
export type HrPayrollCloseTimesheetStatus =
  HrPayrollCloseHubResult['gates']['precloseInputs']['timesheetPeriodStatus'];

export type HrPayrollCloseHubAiStatus = Awaited<
  ReturnType<LudyClient['hr']['payroll']['closeHub']['aiStatus']>
>;
export type HrPayrollCloseHubAuditResult = Awaited<
  ReturnType<LudyClient['hr']['payroll']['closeHub']['audit']>
>;
export type HrPayrollCloseAiMode = HrPayrollCloseHubAuditResult['ai'];

export type HrBankFileSummary = Awaited<
  ReturnType<LudyClient['hr']['payroll']['bankFileSummary']>
>;

export type HrPayrollVietQrList = Awaited<
  ReturnType<LudyClient['hr']['payroll']['vietqrList']>
>;
export type HrPayrollVietQrItem = HrPayrollVietQrList['items'][number];
export type HrPayrollVietQrStatus = HrPayrollVietQrItem['status'];

export type HrBranchPayrollCostResult = Awaited<
  ReturnType<LudyClient['hr']['payroll']['branchCost']['get']>
>;
export type HrBranchPayrollCostRow = HrBranchPayrollCostResult['branches'][number];
export type HrBranchFloaterTransferRow = HrBranchPayrollCostResult['floaterTransfers'][number];
export type HrAttendancePayDeterministicCheck =
  HrBranchPayrollCostResult['deterministicChecks'][number];

export type HrAttendancePayPreviewResult = Awaited<
  ReturnType<LudyClient['hr']['payroll']['attendancePay']['preview']>
>;
export type HrAttendancePayPreviewRow = HrAttendancePayPreviewResult['rows'][number];

export type HrSelfAttendancePayResult = Awaited<
  ReturnType<LudyClient['hr']['self']['attendancePay']['get']>
>;
export type HrSelfAttendanceBonusStatus = NonNullable<
  HrSelfAttendancePayResult['attendanceBonus']
>;
export type HrSelfPerWorkedDayAllowance =
  HrSelfAttendancePayResult['perWorkedDayAllowances'][number];

export const HR_PAYROLL_CLOSE_QUERY_PREFIX = ['hr', 'payroll-close'] as const;
export const HR_PAYROLL_VIETQR_QUERY_PREFIX = ['hr', 'payroll-vietqr'] as const;
export const HR_BRANCH_PAYROLL_COST_QUERY_PREFIX = ['hr', 'branch-payroll-cost'] as const;
export const HR_ATTENDANCE_PAY_QUERY_PREFIX = ['hr', 'attendance-pay'] as const;
export const HR_SELF_ATTENDANCE_PAY_QUERY_PREFIX = ['hr', 'self-attendance-pay'] as const;
export const HR_PAYROLL_RUNS_DEFAULT_LIMIT = 24;
export const HR_PAYROLL_RUNS_MAX_LIMIT = 120;

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export type VietQrFilter = 'all' | 'ready' | 'attention';

export function canAccessPayrollClose(role: OrgRole): boolean {
  return role === 'owner' || role === 'admin';
}

export function hrPayrollRunsQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
) {
  return ['hr', 'payroll-close', 'runs', serverUrl, orgSlug, userId ?? ''] as const;
}

export function hrPayrollCloseHubQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  month: string,
  legalEntityId?: string | null,
) {
  return [
    'hr',
    'payroll-close',
    'hub',
    serverUrl,
    orgSlug,
    userId ?? '',
    month,
    legalEntityId ?? '',
  ] as const;
}

export function hrPayrollCloseAiStatusQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  legalEntityId?: string | null,
) {
  return [
    'hr',
    'payroll-close',
    'ai-status',
    serverUrl,
    orgSlug,
    userId ?? '',
    legalEntityId ?? '',
  ] as const;
}

export function hrPayrollBankSummaryQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  runId: string,
) {
  return ['hr', 'payroll-close', 'bank-summary', serverUrl, orgSlug, userId ?? '', runId] as const;
}

export function hrPayrollVietQrQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  runId: string,
) {
  return ['hr', 'payroll-vietqr', serverUrl, orgSlug, userId ?? '', runId] as const;
}

export function hrBranchPayrollCostQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  runId: string,
  month: string,
  legalEntityId?: string | null,
  lang: Locale = 'vi',
) {
  return [
    'hr',
    'branch-payroll-cost',
    serverUrl,
    orgSlug,
    userId ?? '',
    runId,
    month,
    legalEntityId ?? '',
    lang,
  ] as const;
}

export function hrAttendancePayPreviewQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  runId: string,
) {
  return ['hr', 'attendance-pay', 'preview', serverUrl, orgSlug, userId ?? '', runId] as const;
}

/**
 * Cancels and removes cached branch-payroll-cost and attendance-pay preview entries belonging
 * to payroll runs other than `activeRunId`, without aborting the newly selected run's query.
 */
export function evictStaleRunAttendancePayQueries(
  qc: PayrollCloseQueryClientPort,
  activeRunId: string,
): void {
  const isStaleBranchCost = (q: { queryKey: readonly unknown[] }) =>
    q.queryKey[5] !== activeRunId;
  const isStaleAttendancePay = (q: { queryKey: readonly unknown[] }) =>
    q.queryKey[6] !== activeRunId;
  void Promise.resolve(
    qc.cancelQueries?.({
      queryKey: HR_BRANCH_PAYROLL_COST_QUERY_PREFIX,
      predicate: isStaleBranchCost,
    }),
  ).catch(() => undefined);
  void Promise.resolve(
    qc.cancelQueries?.({
      queryKey: HR_ATTENDANCE_PAY_QUERY_PREFIX,
      predicate: isStaleAttendancePay,
    }),
  ).catch(() => undefined);
  qc.removeQueries({
    queryKey: HR_BRANCH_PAYROLL_COST_QUERY_PREFIX,
    predicate: isStaleBranchCost,
  });
  qc.removeQueries({
    queryKey: HR_ATTENDANCE_PAY_QUERY_PREFIX,
    predicate: isStaleAttendancePay,
  });
}

export function hrSelfAttendancePayScopeKey(serverUrl: string, orgSlug: string) {
  return ['hr', 'self-attendance-pay', serverUrl, orgSlug] as const;
}

export function hrSelfAttendancePayQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  month: string,
) {
  return ['hr', 'self-attendance-pay', serverUrl, orgSlug, userId ?? '', month] as const;
}

type PayrollCloseQueryClientPort = Pick<QueryClient, 'removeQueries'> &
  Partial<Pick<QueryClient, 'cancelQueries'>>;

/**
 * Cancels in-flight requests and purges all memory-only payroll-close, VietQR,
 * actual branch payroll cost, and attendance-pay caches.
 * Must be invoked on Hide, tab leave, pill switch, backgrounding, org switch, and session lock.
 */
export function purgePayrollCloseQueries(qc: PayrollCloseQueryClientPort): void {
  void Promise.resolve(qc.cancelQueries?.({ queryKey: HR_PAYROLL_CLOSE_QUERY_PREFIX })).catch(
    () => undefined,
  );
  void Promise.resolve(qc.cancelQueries?.({ queryKey: HR_PAYROLL_VIETQR_QUERY_PREFIX })).catch(
    () => undefined,
  );
  void Promise.resolve(qc.cancelQueries?.({ queryKey: HR_BRANCH_PAYROLL_COST_QUERY_PREFIX })).catch(
    () => undefined,
  );
  void Promise.resolve(qc.cancelQueries?.({ queryKey: HR_ATTENDANCE_PAY_QUERY_PREFIX })).catch(
    () => undefined,
  );
  qc.removeQueries({ queryKey: HR_PAYROLL_CLOSE_QUERY_PREFIX });
  qc.removeQueries({ queryKey: HR_PAYROLL_VIETQR_QUERY_PREFIX });
  qc.removeQueries({ queryKey: HR_BRANCH_PAYROLL_COST_QUERY_PREFIX });
  qc.removeQueries({ queryKey: HR_ATTENDANCE_PAY_QUERY_PREFIX });
}

export function createPayrollCloseGate(deps: {
  authenticate: (prompt: string) => Promise<boolean>;
  level?: () => Promise<'none' | 'passcode' | 'biometric'>;
  purgeQueries: () => void;
  isScopeActive?: () => boolean;
}) {
  return createPayslipGate(deps);
}

export type PayrollCloseFailureReason =
  | HrActionFailureReason
  | 'biometric-locked'
  | 'invalid-month'
  | 'invalid-run-id'
  | 'run-not-approved'
  | 'vietqr-too-many-people'
  | 'bank-file-mismatch'
  | 'bank-file-negative'
  | 'run-not-found'
  | 'rate-limited';

export function classifyPayrollCloseError(error: unknown): {
  reason: PayrollCloseFailureReason;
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
    base.reason === 'forbidden'
  ) {
    return base;
  }

  switch (code) {
    case 'HR_RUN_NOT_APPROVED':
      return { reason: 'run-not-approved', code, status, message };
    case 'HR_VIETQR_TOO_MANY_PEOPLE':
      return { reason: 'vietqr-too-many-people', code, status, message };
    case 'HR_BANK_FILE_MISMATCH':
      return { reason: 'bank-file-mismatch', code, status, message };
    case 'HR_BANK_FILE_NEGATIVE':
      return { reason: 'bank-file-negative', code, status, message };
    case 'HR_RUN_NOT_FOUND':
      return { reason: 'run-not-found', code, status, message };
    case 'HR_EMPLOYEE_NOT_FOUND':
      return { reason: 'not-found', code, status, message };
    case 'RATE_LIMITED':
      return { reason: 'rate-limited', code, status, message };
    default:
      if (status === 429) {
        return { reason: 'rate-limited', code, status, message };
      }
      return base;
  }
}

export function payrollCloseFailureMessageKey(reason: PayrollCloseFailureReason): MessageKey {
  switch (reason) {
    case 'biometric-locked':
      return 'hr.payrollClose.gate.lockedPlaceholder';
    case 'invalid-month':
      return 'hr.payrollClose.error.invalidMonth';
    case 'invalid-run-id':
      return 'hr.payrollClose.error.runNotFound';
    case 'run-not-approved':
      return 'hr.payrollClose.error.runNotApproved';
    case 'vietqr-too-many-people':
      return 'hr.payrollClose.error.tooManyPeople';
    case 'bank-file-mismatch':
      return 'hr.payrollClose.error.bankMismatch';
    case 'bank-file-negative':
      return 'hr.payrollClose.error.bankNegative';
    case 'run-not-found':
      return 'hr.payrollClose.error.runNotFound';
    case 'rate-limited':
      return 'hr.payrollClose.error.rateLimited';
    case 'forbidden':
      return 'hr.payrollClose.error.forbidden';
    default:
      return hrFailureMessageKey(reason);
  }
}

export function isValidPayrollMonth(month: string | null | undefined): boolean {
  return Boolean(month && MONTH_RE.test(month.trim()));
}

export function buildPayrollRunsListInput(params?: {
  limit?: number;
  legalEntityId?: string | null;
}): { limit: number; legalEntityId?: string } {
  const rawLimit = params?.limit ?? HR_PAYROLL_RUNS_DEFAULT_LIMIT;
  const limit = Number.isFinite(rawLimit)
    ? Math.min(HR_PAYROLL_RUNS_MAX_LIMIT, Math.max(1, Math.trunc(rawLimit)))
    : HR_PAYROLL_RUNS_DEFAULT_LIMIT;
  const le = params?.legalEntityId?.trim();
  return le ? { limit, legalEntityId: le } : { limit };
}

export function buildPayrollCloseHubReadInput(params: {
  month: string;
  legalEntityId?: string | null;
}):
  | { ok: true; payload: { month: string; legalEntityId?: string } }
  | { ok: false; reason: 'invalid-month' } {
  const month = params.month.trim();
  if (!isValidPayrollMonth(month)) {
    return { ok: false, reason: 'invalid-month' };
  }
  const le = params.legalEntityId?.trim();
  return {
    ok: true,
    payload: le ? { month, legalEntityId: le } : { month },
  };
}

export function buildPayrollCloseHubAiStatusInput(params?: {
  legalEntityId?: string | null;
}): { legalEntityId?: string } {
  const le = params?.legalEntityId?.trim();
  return le ? { legalEntityId: le } : {};
}

export function buildPayrollCloseHubAuditInput(params: {
  month: string;
  legalEntityId?: string | null;
  lang: Locale;
  withAi?: boolean;
}):
  | {
      ok: true;
      payload: { month: string; legalEntityId?: string; lang: Locale; withAi: boolean };
    }
  | { ok: false; reason: 'invalid-month' } {
  const month = params.month.trim();
  if (!isValidPayrollMonth(month)) {
    return { ok: false, reason: 'invalid-month' };
  }
  const le = params.legalEntityId?.trim();
  return {
    ok: true,
    payload: {
      month,
      ...(le ? { legalEntityId: le } : {}),
      lang: params.lang,
      withAi: params.withAi ?? true,
    },
  };
}

export function buildPayrollRunIdInput(
  runId: string,
): { ok: true; payload: { runId: string } } | { ok: false; reason: 'invalid-run-id' } {
  const trimmed = runId.trim();
  if (!trimmed) {
    return { ok: false, reason: 'invalid-run-id' };
  }
  return { ok: true, payload: { runId: trimmed } };
}

const UNSIGNED_DECIMAL_RE = /^\d+(?:\.\d+)?$/;

/**
 * Formats a signed VND decimal-string delta without converting through JS `number`.
 */
export function formatSignedVndDelta(
  raw: string | null | undefined,
  locale: Locale = 'vi',
): string {
  if (!raw || isZeroMoney(raw)) {
    return formatMoney('0', 'VND', locale);
  }
  const trimmed = raw.trim();
  const isNegative = trimmed.startsWith('-');
  const unsigned = isNegative || trimmed.startsWith('+') ? trimmed.slice(1) : trimmed;
  if (!UNSIGNED_DECIMAL_RE.test(unsigned) || isZeroMoney(unsigned)) {
    return formatMoney('0', 'VND', locale);
  }
  const formatted = formatMoney(unsigned, 'VND', locale);
  return isNegative ? `-${formatted}` : `+${formatted}`;
}

export interface PayrollCloseAuditDisplay {
  isAi: boolean;
  aiMode: HrPayrollCloseAiMode;
  tainted: true;
  text: string;
  highlights: readonly string[];
  nextActions: readonly string[];
}

export function resolvePayrollCloseAuditDisplay(
  result: HrPayrollCloseHubAuditResult,
): PayrollCloseAuditDisplay {
  const aiUsed = result.ai === 'used' && result.summary.trim().length > 0;
  return {
    isAi: aiUsed,
    aiMode: result.ai,
    tainted: result.tainted,
    text: aiUsed ? result.summary.trim() : result.deterministicSummary,
    highlights: result.highlights,
    nextActions: result.nextActions,
  };
}

export function filterVietQrItems(
  items: readonly HrPayrollVietQrItem[],
  filter: VietQrFilter,
): HrPayrollVietQrItem[] {
  if (filter === 'all') return [...items];
  if (filter === 'ready') return items.filter((item) => item.status === 'ready');
  return items.filter((item) => item.status !== 'ready');
}

export function resolveSelectedPayrollRun(
  runs: readonly HrPayrollRunSummary[],
  selectedRunId: string | null,
): HrPayrollRunSummary | null {
  if (runs.length === 0) return null;
  if (selectedRunId) {
    const found = runs.find((r) => r.id === selectedRunId);
    if (found) return found;
  }
  return runs[0] ?? null;
}

export function overallStatusBadgeTone(
  status: HrPayrollCloseOverallStatus,
): 'danger' | 'warn' | 'success' | 'info' {
  switch (status) {
    case 'blocked':
      return 'danger';
    case 'attention':
      return 'warn';
    case 'ready':
      return 'success';
    case 'closed':
      return 'info';
  }
}

export function stepStatusBadgeTone(
  status: HrPayrollCloseStepStatus,
): 'success' | 'warn' | 'danger' | 'info' {
  switch (status) {
    case 'done':
      return 'success';
    case 'warning':
      return 'warn';
    case 'blocked':
      return 'danger';
    case 'pending':
      return 'info';
  }
}

export function vietqrStatusBadgeTone(
  status: HrPayrollVietQrStatus,
): 'success' | 'warn' | 'danger' {
  switch (status) {
    case 'ready':
      return 'success';
    case 'missing_account':
    case 'missing_bank':
      return 'danger';
    case 'unsupported_bank_bin':
    case 'invalid_account_format':
      return 'warn';
  }
}

export function buildVietQrShareText(params: {
  item: HrPayrollVietQrItem;
  month: string;
  locale: Locale;
  labels: {
    heading: string;
    recipient: string;
    bank: string;
    account: string;
    amount: string;
    memo: string;
    disclaimer: string;
  };
}): string {
  const { item, month, locale, labels } = params;
  const bankLabel =
    item.bankShortName && item.bankCode
      ? `${item.bankShortName} (${item.bankCode})`
      : (item.bankShortName ?? item.bankCode ?? '-');
  const accountText = item.accountNumber ?? item.maskedAccount ?? '-';
  const formattedAmount = formatMoney(item.amount, 'VND', locale);
  const lines = [
    `${labels.heading} (${month})`,
    `${labels.recipient}: ${item.displayName}`,
    `${labels.bank}: ${bankLabel}`,
    `${labels.account}: ${accountText}`,
    `${labels.amount}: ${formattedAmount}`,
    `${labels.memo}: ${item.memo}`,
    labels.disclaimer,
  ];
  return lines.join('\n');
}

export function buildBranchPayrollCostInput(params?: {
  runId?: string | null;
  month?: string | null;
  legalEntityId?: string | null;
  lang?: Locale;
}):
  | {
      ok: true;
      payload: { runId?: string; month?: string; legalEntityId?: string; lang: Locale };
    }
  | { ok: false; reason: 'invalid-month' } {
  const runId = params?.runId?.trim() ?? '';
  const rawMonth = params?.month?.trim() ?? '';
  if (rawMonth.length > 0 && !isValidPayrollMonth(rawMonth)) {
    return { ok: false, reason: 'invalid-month' };
  }
  const legalEntityId = params?.legalEntityId?.trim() ?? '';
  const lang: Locale = params?.lang === 'en' ? 'en' : 'vi';
  return {
    ok: true,
    payload: {
      ...(runId ? { runId } : {}),
      ...(rawMonth ? { month: rawMonth } : {}),
      ...(legalEntityId ? { legalEntityId } : {}),
      lang,
    },
  };
}

export function buildAttendancePayPreviewInput(
  runId: string,
): { ok: true; payload: { runId: string } } | { ok: false; reason: 'invalid-run-id' } {
  return buildPayrollRunIdInput(runId);
}

export function buildSelfAttendancePayInput(params?: {
  month?: string | null;
}): { ok: true; payload: { month?: string } } | { ok: false; reason: 'invalid-month' } {
  const rawMonth = params?.month?.trim() ?? '';
  if (!rawMonth) {
    return { ok: true, payload: {} };
  }
  if (!isValidPayrollMonth(rawMonth)) {
    return { ok: false, reason: 'invalid-month' };
  }
  return { ok: true, payload: { month: rawMonth } };
}

/**
 * Formats a signed percentage decimal-string delta without converting through JS `number`.
 */
export function formatSignedPercentDelta(
  raw: string | null | undefined,
  locale: Locale = 'vi',
): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const isNegative = trimmed.startsWith('-');
  const unsigned = isNegative || trimmed.startsWith('+') ? trimmed.slice(1) : trimmed;
  if (!UNSIGNED_DECIMAL_RE.test(unsigned)) return null;
  if (isZeroMoney(unsigned)) {
    return '0%';
  }
  const formatted = formatDecimalString(unsigned, locale);
  if (!formatted) return null;
  return isNegative ? `-${formatted}%` : `+${formatted}%`;
}

export function isPositiveDecimalString(raw: string | null | undefined): boolean {
  return isPositiveMoney(raw);
}

export function isNonZeroDecimalString(raw: string | null | undefined): boolean {
  return Boolean(raw && !isZeroMoney(raw));
}

/**
 * Automatically hides the Actual Branch Payroll Cost card when the organization has 0 branches
 * or when no payroll run exists yet for the requested scope.
 */
export function shouldShowBranchPayrollCostCard(
  data: HrBranchPayrollCostResult | null | undefined,
): data is HrBranchPayrollCostResult {
  return Boolean(data && data.hasBranches && data.runId !== null);
}

/**
 * Cleanly hides the employee self-service attendance pay card when neither an active
 * attendance bonus policy nor any per-worked-day allowance applies.
 */
export function shouldShowSelfAttendancePayCard(
  data: HrSelfAttendancePayResult | null | undefined,
): data is HrSelfAttendancePayResult {
  return Boolean(data && (data.attendanceBonus !== null || data.perWorkedDayAllowances.length > 0));
}

/**
 * Strictly gates self-service attendance pay queries to linked STAFF_ROLES (never viewer, never unlinked).
 */
export function canQuerySelfAttendancePay(params: {
  role: OrgRole;
  employeeLinked: boolean;
  isReadOnly: boolean;
  isActive: boolean;
}): boolean {
  return (
    canAccessHrSelfService(params.role) &&
    params.employeeLinked &&
    !params.isReadOnly &&
    params.isActive
  );
}

export type AttendancePayReadinessStatus = 'synced' | 'pending_sync' | 'attention';

export interface AttendancePayReadinessSummary {
  status: AttendancePayReadinessStatus;
  tone: 'success' | 'warn' | 'danger';
  isDraftRun: boolean;
  employeeCount: number;
  qualifiedCount: number;
  forfeitedCount: number;
  nearMissCount: number;
  changedLineCount: number;
  manualOverrideCount: number;
  mealPitCapExceededCount: number;
  checks: readonly HrAttendancePayDeterministicCheck[];
}

export function resolveAttendancePayReadiness(
  preview: HrAttendancePayPreviewResult,
): AttendancePayReadinessSummary {
  const { totals, deterministicChecks } = preview;
  const isDraftRun = preview.runStatus === 'draft';
  const hasCriticalCheck = deterministicChecks.some((c) => c.severity === 'critical');
  const hasWarnCheck = deterministicChecks.some((c) => c.severity === 'warn');

  let status: AttendancePayReadinessStatus = 'synced';
  let tone: 'success' | 'warn' | 'danger' = 'success';

  if (isDraftRun && totals.changedLineCount > 0) {
    status = 'pending_sync';
    tone = hasCriticalCheck ? 'danger' : 'warn';
  } else if (
    totals.nearMissCount > 0 ||
    totals.mealPitCapExceededCount > 0 ||
    hasCriticalCheck ||
    hasWarnCheck
  ) {
    status = 'attention';
    tone = hasCriticalCheck ? 'danger' : 'warn';
  }

  return {
    status,
    tone,
    isDraftRun,
    employeeCount: totals.employeeCount,
    qualifiedCount: totals.qualifiedCount,
    forfeitedCount: totals.forfeitedCount,
    nearMissCount: totals.nearMissCount,
    changedLineCount: totals.changedLineCount,
    manualOverrideCount: totals.manualOverrideCount,
    mealPitCapExceededCount: totals.mealPitCapExceededCount,
    checks: deterministicChecks,
  };
}

export function formatDeterministicCheckSummary(
  check: HrAttendancePayDeterministicCheck,
  locale: Locale,
): string {
  return locale === 'en' ? check.summaryEn : check.summaryVi;
}

export function deterministicCheckTone(
  severity: HrAttendancePayDeterministicCheck['severity'],
): 'info' | 'warn' | 'danger' {
  if (severity === 'critical') return 'danger';
  if (severity === 'warn') return 'warn';
  return 'info';
}

export function resolveSelfAttendanceBonusTone(
  bonus: HrSelfAttendanceBonusStatus,
): 'success' | 'warn' | 'danger' {
  if (bonus.qualified) return 'success';
  if (bonus.nearMiss) return 'warn';
  return 'danger';
}
