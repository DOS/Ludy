// SPDX-License-Identifier: AGPL-3.0-only
// Pure TS models, biometric gate wrapper, memory-only cache-purge helper, error classification,
// decimal-string money formatters, and VietQR filtering/share builders for Mobile Payroll Close Hub
// and Micro-SME VietQR Payout (issue #9664).

import type { LudyClient } from '@ludy/client';
import type { QueryClient } from '@tanstack/react-query';
import type { MessageKey } from '../../i18n.ts';
import { isPositiveMoney, isZeroMoney, type Locale } from '../approvals/format.ts';
import { readErrorCodeAndStatus } from '../approvals/model.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  formatHrMoney,
  formatSignedHrMoneyDelta,
  isGlobalHrPack,
  normalizeHrCurrency,
  resolveHrCurrency,
  type HrLocalizationPack,
} from './currency.ts';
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
export type HrAttendancePayDeterministicCheck =
  HrBranchPayrollCostResult['deterministicChecks'][number];

export type HrAttendancePayPreviewResult = Awaited<
  ReturnType<LudyClient['hr']['payroll']['attendancePay']['preview']>
>;

export type HrSelfAttendancePayResult = Awaited<
  ReturnType<LudyClient['hr']['self']['attendancePay']['get']>
>;
export type HrSelfAttendanceBonusStatus = NonNullable<
  HrSelfAttendancePayResult['attendanceBonus']
>;

export type HrGlobalPayrollBriefResult = Awaited<
  ReturnType<LudyClient['hr']['payroll']['globalBrief']>
>;
export type HrGlobalPayrollAiStatusResult = Awaited<
  ReturnType<LudyClient['hr']['payroll']['globalAiStatus']>
>;
export type HrGlobalPayrollDeterministicCheck = HrGlobalPayrollBriefResult['checks'][number];
export type HrGlobalPayrollCheckCode = HrGlobalPayrollDeterministicCheck['code'];
export type HrGlobalPayrollBriefAiReason = HrGlobalPayrollBriefResult['ai']['reason'];

export const HR_GLOBAL_PAYROLL_CHECK_CODES = [
  'global_missing_payout_details',
  'global_net_variance_outlier',
  'global_vn_statutory_leak_guard',
] as const satisfies readonly HrGlobalPayrollCheckCode[];

export const HR_PAYROLL_CLOSE_QUERY_PREFIX = ['hr', 'payroll-close'] as const;
export const HR_PAYROLL_VIETQR_QUERY_PREFIX = ['hr', 'payroll-vietqr'] as const;
export const HR_BRANCH_PAYROLL_COST_QUERY_PREFIX = ['hr', 'branch-payroll-cost'] as const;
export const HR_ATTENDANCE_PAY_QUERY_PREFIX = ['hr', 'attendance-pay'] as const;
export const HR_GLOBAL_PAYROLL_QUERY_PREFIX = ['hr', 'global-payroll'] as const;

export const GLOBAL_PAYROLL_CACHE_PURGE_TRIGGERS = [
  'tab-leave',
  'app-background',
  'org-switch',
  'session-revoked',
  'not-linked',
] as const;
export type GlobalPayrollCachePurgeTrigger =
  (typeof GLOBAL_PAYROLL_CACHE_PURGE_TRIGGERS)[number];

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

export function hrGlobalPayrollScopeKey(
  serverUrl: string,
  orgSlug: string,
): readonly ['hr', 'global-payroll', string, string] {
  return ['hr', 'global-payroll', serverUrl, orgSlug] as const;
}

export function hrGlobalPayrollAiStatusQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
): readonly ['hr', 'global-payroll', string, string, string, 'ai-status'] {
  return ['hr', 'global-payroll', serverUrl, orgSlug, userId ?? '', 'ai-status'] as const;
}

export function hrGlobalPayrollBriefQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  runId: string,
  lang: Locale,
): readonly ['hr', 'global-payroll', string, string, string, 'brief', string, Locale] {
  return ['hr', 'global-payroll', serverUrl, orgSlug, userId ?? '', 'brief', runId, lang] as const;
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
 * Cancels in-flight requests and purges all memory-only Global Mode payroll queries (`['hr', 'global-payroll']`).
 * Must be invoked on all 5 cache-purge triggers: tab leave, AppState inactive/background,
 * org switch, session lock/revocation, and not-linked revocation.
 */
export function purgeGlobalPayrollQueries(qc: PayrollCloseQueryClientPort): void {
  qc.removeQueries({ queryKey: HR_GLOBAL_PAYROLL_QUERY_PREFIX });
  void Promise.resolve(qc.cancelQueries?.({ queryKey: HR_GLOBAL_PAYROLL_QUERY_PREFIX }))
    .catch(() => undefined)
    .finally(() => {
      qc.removeQueries({ queryKey: HR_GLOBAL_PAYROLL_QUERY_PREFIX });
    });
}

/**
 * Cancels in-flight requests and purges all memory-only payroll-close, VietQR,
 * actual branch payroll cost, attendance-pay, and global-payroll caches.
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
  purgeGlobalPayrollQueries(qc);
}

/**
 * Purges all sensitive Global Mode & Payroll Close caches across the 5 lifecycle triggers:
 * tab-leave, app-background (inactive/background), org-switch, session-revoked, and not-linked.
 */
export function purgeGlobalPayrollQueriesForTrigger(
  qc: PayrollCloseQueryClientPort,
  _trigger: GlobalPayrollCachePurgeTrigger,
): void {
  purgePayrollCloseQueries(qc);
  purgeGlobalPayrollQueries(qc);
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

export function buildGlobalPayrollBriefInput(params: {
  runId: string;
  lang: Locale;
}):
  | { ok: true; payload: { runId: string; lang: Locale } }
  | { ok: false; reason: 'invalid-run-id' } {
  const runId = params.runId.trim();
  if (!runId) {
    return { ok: false, reason: 'invalid-run-id' };
  }
  return {
    ok: true,
    payload: {
      runId,
      lang: params.lang === 'en' ? 'en' : 'vi',
    },
  };
}

/**
 * Filters close-hub checklist stages for the active localization pack:
 * Global Mode hides Vietnam-only BHXH C12-TS reconciliation (`bhxh_c12`), while VN keeps all 6 stages.
 */
export function filterCloseHubStepsForPack(
  steps: readonly HrPayrollCloseStep[],
  pack: HrLocalizationPack,
): HrPayrollCloseStep[] {
  if (isGlobalHrPack(pack)) {
    return steps.filter((step) => step.id !== 'bhxh_c12');
  }
  return [...steps];
}

export function resolveVisibleCloseHubReadiness(steps: readonly HrPayrollCloseStep[]): {
  completed: number;
  total: number;
  pct: number;
} {
  const total = steps.length;
  if (total === 0) return { completed: 0, total: 0, pct: 0 };
  const completed = steps.filter((step) => step.status === 'done').length;
  const pct = Math.round((completed / total) * 100);
  return { completed, total, pct };
}

/**
 * Derives Close Hub overallStatus from the visible step list for Global Mode using
 * the server's exact precedence (blocked -> closed -> attention -> ready), so hiding
 * Vietnam-only `bhxh_c12` never leaves an unrelated attention/blocked badge on 5/5 clean runs.
 */
export function resolveVisibleCloseHubOverallStatus(params: {
  steps: readonly HrPayrollCloseStep[];
  runState: HrPayrollCloseRunState;
  fallbackOverallStatus: HrPayrollCloseOverallStatus;
  pack: HrLocalizationPack;
}): HrPayrollCloseOverallStatus {
  if (!isGlobalHrPack(params.pack)) {
    return params.fallbackOverallStatus;
  }
  const blockingCount = params.steps.reduce((acc, s) => acc + s.blockingCount, 0);
  if (blockingCount > 0) return 'blocked';
  if (params.runState === 'closed') return 'closed';
  const warningCount = params.steps.reduce((acc, s) => acc + s.warningCount, 0);
  const completedCount = params.steps.filter((s) => s.status === 'done').length;
  if (warningCount > 0 || completedCount < params.steps.length) return 'attention';
  return 'ready';
}

/**
 * VietQR payout is strictly Vietnam (`vn`) + `'VND'` only.
 */
export function shouldShowVietQrSection(pack: HrLocalizationPack, currency: string): boolean {
  return !isGlobalHrPack(pack) && normalizeHrCurrency(currency) === 'VND';
}

export function globalPayrollCheckCodeMessageKey(code: HrGlobalPayrollCheckCode): MessageKey {
  switch (code) {
    case 'global_missing_payout_details':
      return 'hr.payrollClose.global.ly.check.global_missing_payout_details';
    case 'global_net_variance_outlier':
      return 'hr.payrollClose.global.ly.check.global_net_variance_outlier';
    case 'global_vn_statutory_leak_guard':
      return 'hr.payrollClose.global.ly.check.global_vn_statutory_leak_guard';
  }
}

export function globalPayrollCheckUnavailableMessageKey(
  code: HrGlobalPayrollCheckCode,
): MessageKey {
  switch (code) {
    case 'global_missing_payout_details':
      return 'hr.payrollClose.global.ly.checkUnavailable.global_missing_payout_details';
    case 'global_net_variance_outlier':
      return 'hr.payrollClose.global.ly.checkUnavailable.global_net_variance_outlier';
    case 'global_vn_statutory_leak_guard':
      return 'hr.payrollClose.global.ly.checkUnavailable.global_vn_statutory_leak_guard';
  }
}

export interface GlobalPayrollCheckDisplayItem {
  check: HrGlobalPayrollDeterministicCheck;
  unavailable: boolean;
}

export interface GlobalPayrollBriefState {
  source: 'server' | 'local';
  data: HrGlobalPayrollBriefResult;
}

/**
 * Only server-computed Global Payroll briefs may override live check badges. Local fallback
 * briefs preserve unavailable/pending states so a failed brief never masks live or late-arriving
 * missing-payout / variance warnings.
 */
export function selectServerGlobalPayrollBrief(
  state: GlobalPayrollBriefState | null | undefined,
): HrGlobalPayrollBriefResult | null {
  if (!state || state.source !== 'server') return null;
  return state.data;
}

/**
 * Resets all run-scoped UI state and stale per-run React Query caches when switching
 * between pay runs (Run A -> Run B) or clearing the active run (Run B -> '').
 */
export function resetPayrollCloseRunScopedState(params: {
  qc: QueryClient;
  nextRunId: string;
  bumpRequestEpoch: () => void;
  clearAuditState: () => void;
  clearGlobalBriefState: () => void;
  clearVietQrState: () => void;
  evictStaleAttendancePay?: (qc: QueryClient, runId: string) => void;
}): void {
  params.bumpRequestEpoch();
  params.clearAuditState();
  params.clearGlobalBriefState();
  params.clearVietQrState();
  void Promise.resolve(
    params.qc.cancelQueries({ queryKey: HR_PAYROLL_VIETQR_QUERY_PREFIX }),
  ).catch(() => undefined);
  params.qc.removeQueries({ queryKey: HR_PAYROLL_VIETQR_QUERY_PREFIX });
  const evict = params.evictStaleAttendancePay ?? evictStaleRunAttendancePayQueries;
  evict(params.qc, params.nextRunId);
}

export function globalPayrollCheckTone(
  check: Pick<HrGlobalPayrollDeterministicCheck, 'severity' | 'count'>,
): 'warn' | 'info' {
  if (check.severity === 'warn' || check.count > 0) return 'warn';
  return 'info';
}

export function globalPayrollBriefAiReasonTone(
  reason: HrGlobalPayrollBriefAiReason,
): 'info' | 'warn' {
  if (reason === 'ok' || reason === 'off') return 'info';
  return 'warn';
}

export function globalPayrollBriefAiReasonMessageKey(
  reason: HrGlobalPayrollBriefAiReason,
): MessageKey {
  switch (reason) {
    case 'ok':
      return 'hr.payrollClose.global.ly.aiState.ok';
    case 'off':
      return 'hr.payrollClose.global.ly.aiState.off';
    case 'budget':
      return 'hr.payrollClose.global.ly.aiState.budget';
    case 'rate_limited':
      return 'hr.payrollClose.global.ly.aiState.rate_limited';
    case 'refused':
      return 'hr.payrollClose.global.ly.aiState.refused';
    case 'unavailable':
      return 'hr.payrollClose.global.ly.aiState.unavailable';
  }
}

/**
 * Resolves all 3 Ly deterministic llmCost: 0 Global Payroll checks along with explicit
 * `unavailable` flags when upstream bank-summary, server Global brief (`>= 25%` same-currency
 * variance outlier rule), or run totals have not loaded yet, preventing false all-clear or
 * mismatched >20% Close Hub badges before `hr.payroll.globalBrief` runs.
 */
export function resolveGlobalPayrollCheckDisplayItems(params: {
  brief?: HrGlobalPayrollBriefResult | null;
  missingPayoutCount?: number | null;
  /** Optional `>= 25%` Global variance outlier count (never pass Close Hub's >20% `varianceAnomalyCount`). */
  varianceAnomalyCount?: number | null;
  run?: HrPayrollRunSummary | null;
}): GlobalPayrollCheckDisplayItem[] {
  const byCode = new Map<HrGlobalPayrollCheckCode, HrGlobalPayrollDeterministicCheck>();
  if (params.brief) {
    for (const check of params.brief.checks) {
      byCode.set(check.code, {
        ...check,
        llmCost: 0,
      });
    }
  }

  const missingKnown =
    typeof params.missingPayoutCount === 'number' && Number.isFinite(params.missingPayoutCount);
  const missingCount = missingKnown ? Math.max(0, Math.trunc(params.missingPayoutCount!)) : 0;

  const varianceKnown =
    typeof params.varianceAnomalyCount === 'number' &&
    Number.isFinite(params.varianceAnomalyCount);
  const varianceCount = varianceKnown ? Math.max(0, Math.trunc(params.varianceAnomalyCount!)) : 0;

  const runTotals = params.run?.totals ?? null;
  const runKnown = runTotals !== null;
  const hasVnLeak = Boolean(
    runTotals &&
      (!isZeroMoney(runTotals.employeeInsurance) ||
        !isZeroMoney(runTotals.employerInsurance) ||
        !isZeroMoney(runTotals.unionFee)),
  );
  const vnLeakCount = hasVnLeak ? 1 : 0;

  const fallbackByCode: Record<HrGlobalPayrollCheckCode, GlobalPayrollCheckDisplayItem> = {
    global_missing_payout_details: {
      unavailable: !missingKnown,
      check: {
        code: 'global_missing_payout_details',
        severity: missingKnown && missingCount > 0 ? 'warn' : 'info',
        count: missingCount,
        llmCost: 0,
        aliases: [],
        summaryVi: !missingKnown
          ? 'Chưa có dữ liệu kiểm tra tài khoản nhận lương (đang tải hoặc lỗi truy vấn).'
          : missingCount > 0
            ? `Có ${missingCount} nhân sự cần chi lương đang thiếu thông tin tài khoản ngân hàng.`
            : 'Tất cả nhân sự cần chi lương đã có đủ thông tin tài khoản nhận lương.',
        summaryEn: !missingKnown
          ? 'Bank payout readiness data is unavailable (still loading or failed to load).'
          : missingCount > 0
            ? `${missingCount} payable employee(s) are missing bank payout details.`
            : 'All payable employees have bank payout details on file.',
      },
    },
    global_net_variance_outlier: {
      unavailable: !varianceKnown,
      check: {
        code: 'global_net_variance_outlier',
        severity: varianceKnown && varianceCount > 0 ? 'warn' : 'info',
        count: varianceCount,
        llmCost: 0,
        aliases: [],
        summaryVi: !varianceKnown
          ? 'Chưa có dữ liệu kiểm tra biến động thực lĩnh (+/-25%); chạy Ly rà soát trước chi lương để đánh giá.'
          : varianceCount > 0
            ? `Phát hiện ${varianceCount} nhân sự có thực lĩnh biến động từ +/-25% so với kỳ Toàn cầu đã duyệt trước đó cùng tiền tệ.`
            : 'Không có nhân sự nào biến động thực lĩnh từ +/-25% so với kỳ Toàn cầu đã duyệt trước đó cùng tiền tệ.',
        summaryEn: !varianceKnown
          ? 'Net variance (+/-25%) check is unavailable until Ly pre-payout review runs.'
          : varianceCount > 0
            ? `${varianceCount} employee(s) have a net pay variance of +/-25% or more vs the prior approved Global run in the same currency.`
            : 'No employee net pay shifted by +/-25% or more vs the prior approved Global run in the same currency.',
      },
    },
    global_vn_statutory_leak_guard: {
      unavailable: !runKnown,
      check: {
        code: 'global_vn_statutory_leak_guard',
        severity: runKnown && vnLeakCount > 0 ? 'warn' : 'info',
        count: vnLeakCount,
        llmCost: 0,
        aliases: [],
        summaryVi: !runKnown
          ? 'Chưa có dữ liệu tổng bảng lương để kiểm soát rò rỉ BHXH/TNCN Việt Nam.'
          : vnLeakCount > 0
            ? 'Phát hiện khoản bảo hiểm hoặc công đoàn Việt Nam khác 0 trong bảng lương chế độ Toàn cầu.'
            : 'Đảm bảo sạch BHXH/BHYT/BHTN/KPCĐ Việt Nam trên bảng lương chế độ Toàn cầu.',
        summaryEn: !runKnown
          ? 'Pay run totals are unavailable to verify Vietnam statutory leakage.'
          : vnLeakCount > 0
            ? 'Detected non-zero Vietnam statutory insurance or union amounts on a Global Mode payroll run.'
            : 'Verified zero Vietnam statutory BHXH/BHYT/BHTN/union amounts on this Global Mode run.',
      },
    },
  };

  return HR_GLOBAL_PAYROLL_CHECK_CODES.map((code) => {
    const fromBrief = byCode.get(code);
    if (fromBrief) {
      return { check: fromBrief, unavailable: false };
    }
    return fallbackByCode[code];
  });
}

/**
 * Ensures all 3 Ly deterministic llmCost: 0 Global Payroll checks
 * (`global_missing_payout_details`, `global_net_variance_outlier`, `global_vn_statutory_leak_guard`)
 * are always surfaced in canonical order with 100% AI-off parity.
 */
export function resolveDeterministicGlobalPayrollChecks(params: {
  brief?: HrGlobalPayrollBriefResult | null;
  missingPayoutCount?: number | null;
  varianceAnomalyCount?: number | null;
  run?: HrPayrollRunSummary | null;
}): HrGlobalPayrollDeterministicCheck[] {
  return resolveGlobalPayrollCheckDisplayItems(params).map((item) => item.check);
}

/**
 * 100% deterministic AI-off fallback brief for Global Mode Payroll Close.
 */
export function buildDeterministicGlobalPayrollBrief(params: {
  run: HrPayrollRunSummary;
  locale: Locale;
  orgBaseCurrency?: string | null;
  missingPayoutCount?: number | null;
  varianceAnomalyCount?: number | null;
  reason?: Exclude<HrGlobalPayrollBriefAiReason, 'ok'>;
}): HrGlobalPayrollBriefResult {
  const { run, locale } = params;
  const currency = resolveHrCurrency(run.currency, params.orgBaseCurrency);
  const displayItems = resolveGlobalPayrollCheckDisplayItems({
    run,
    missingPayoutCount: params.missingPayoutCount,
    varianceAnomalyCount: params.varianceAnomalyCount,
  });
  const checks = displayItems.map((item) => item.check);
  const vi = locale === 'vi';
  const grossFmt = formatHrMoney(run.totals.gross, currency, locale);
  const netFmt = formatHrMoney(run.totals.net, currency, locale);
  const withholdingFmt = formatHrMoney(run.totals.pit, currency, locale);

  const summary = vi
    ? `Kỳ lương Toàn cầu ${run.month} (${currency}): ${run.lines} nhân sự, tổng thu nhập ${grossFmt}, khấu trừ thuế tự nguyện ${withholdingFmt}, tổng thực chi ${netFmt}.`
    : `Global payroll run ${run.month} (${currency}): ${run.lines} employee(s), gross ${grossFmt}, voluntary withholding ${withholdingFmt}, net payout ${netFmt}.`;

  const highlights: string[] = [];
  for (const item of displayItems) {
    if (item.unavailable || item.check.count > 0) {
      highlights.push(vi ? item.check.summaryVi : item.check.summaryEn);
    }
  }
  const allChecksKnownAndClear = displayItems.every(
    (item) => !item.unavailable && item.check.count === 0,
  );
  if (allChecksKnownAndClear) {
    highlights.push(
      vi
        ? 'Cả 3 chỉ báo chuẩn xác đều sạch: đủ tài khoản nhận lương, không có biến động bất thường và không rò rỉ khấu trừ bắt buộc VN.'
        : 'All 3 deterministic checks are clear: payout accounts on file, no net variance outliers, and zero Vietnam statutory leakage.',
    );
  }

  const nextActions: string[] = [
    vi
      ? `Chủ doanh nghiệp rà soát bảng lương ${currency} và xuất file CSV chi trả ngân hàng trên Ludy web khi sẵn sàng.`
      : `Owner verifies ${currency} run totals and exports the RFC 4180 CSV bank payout file on Ludy web when ready.`,
  ];

  return {
    runId: run.id,
    month: run.month,
    currency,
    localizationPack: 'global',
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

const UNSIGNED_DECIMAL_RE = /^\d+(?:\.\d+)?$/;

/**
 * Formats a signed currency decimal-string delta without converting through JS `number`.
 */
export function formatSignedVndDelta(
  raw: string | null | undefined,
  locale: Locale = 'vi',
  currency = 'VND',
): string {
  return formatSignedHrMoneyDelta(raw, currency, locale);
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
  currency?: string | null;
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
  const formattedAmount = formatHrMoney(item.amount, resolveHrCurrency(params.currency), locale);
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
  pack: HrLocalizationPack = 'vn',
): AttendancePayReadinessSummary {
  const { totals, deterministicChecks } = preview;
  const isGlobal = isGlobalHrPack(pack);
  const visibleChecks = isGlobal
    ? deterministicChecks.filter((c) => c.code !== 'meal_pit_cap_exceeded')
    : deterministicChecks;
  const effectiveMealCapExceededCount = isGlobal ? 0 : totals.mealPitCapExceededCount;
  const isDraftRun = preview.runStatus === 'draft';
  const hasCriticalCheck = visibleChecks.some((c) => c.severity === 'critical');
  const hasWarnCheck = visibleChecks.some((c) => c.severity === 'warn');

  let status: AttendancePayReadinessStatus = 'synced';
  let tone: 'success' | 'warn' | 'danger' = 'success';

  if (isDraftRun && totals.changedLineCount > 0) {
    status = 'pending_sync';
    tone = hasCriticalCheck ? 'danger' : 'warn';
  } else if (
    totals.nearMissCount > 0 ||
    effectiveMealCapExceededCount > 0 ||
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
    mealPitCapExceededCount: effectiveMealCapExceededCount,
    checks: visibleChecks,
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
