// SPDX-License-Identifier: AGPL-3.0-only
// Pure TS models, exact BigInt decimal-string helpers, 5-trigger cache purge helpers,
// anti-self-approval UI guardrails, @ludy/client input builders, error classifiers, and
// 100% deterministic Ly risk checks/fallback brief for Stage 39C Sales Commissions (issue #10858).

import type { LudyClient } from '@ludy/client';
import type { QueryClient } from '@tanstack/react-query';
import type { MessageKey } from '../../i18n.ts';
import type { Locale } from '../approvals/format.ts';
import { readErrorCodeAndStatus } from '../approvals/model.ts';
import type { OrgRole } from '../conversations/model.ts';
import { formatHrMoney, resolveHrCurrency } from './currency.ts';
import {
  classifyHrActionError,
  formatDecimalString,
  hrFailureMessageKey,
  type HrActionFailureReason,
} from './model.ts';
import { isValidYearMonth } from './trips-advance-model.ts';

export type HrSelfCommissionStatementListResult = Awaited<
  ReturnType<LudyClient['hr']['self']['commission']['statement']['list']>
>;
export type HrCommissionPlanView = NonNullable<HrSelfCommissionStatementListResult['activePlan']>;
export type HrCommissionPresetKind = HrCommissionPlanView['presetKind'];
export type HrCommissionRecognitionBasis = HrCommissionPlanView['recognitionBasis'];
export type HrCommissionRevenueBasis = HrCommissionPlanView['revenueBasis'];
export type HrCommissionTierView = HrCommissionPlanView['tiers'][number];
export type HrCommissionStatementSummary = HrSelfCommissionStatementListResult['summary'];
export type HrCommissionStatementLineView = HrSelfCommissionStatementListResult['items'][number];
export type HrCommissionLineKind = HrCommissionStatementLineView['lineKind'];
export type HrCommissionSourceKind = HrCommissionStatementLineView['sourceKind'];
export type HrCommissionSettlementState = HrCommissionStatementLineView['settlementState'];
export type HrCommissionLineStatus = HrCommissionStatementLineView['status'];

export type HrCommissionStatementListResult = Awaited<
  ReturnType<LudyClient['hr']['commission']['statement']['list']>
>;
export type HrCommissionStatementActionResult = Awaited<
  ReturnType<LudyClient['hr']['commission']['statement']['approve']>
>;
export type HrCommissionBriefResult = Awaited<
  ReturnType<LudyClient['hr']['commission']['brief']>
>;
export type HrCommissionDeterministicCheck = HrCommissionBriefResult['checks'][number];
export type HrCommissionCheckCode = HrCommissionDeterministicCheck['code'];
export type HrCommissionBriefAiReason = HrCommissionBriefResult['ai']['reason'];

export const HR_SELF_COMMISSION_QUERY_PREFIX = ['hr', 'self-commission'] as const;
export const HR_COMMISSION_APPROVAL_QUERY_PREFIX = ['hr', 'commission-approvals'] as const;

export const COMMISSION_CACHE_PURGE_TRIGGERS = [
  'tab-leave',
  'app-background',
  'org-switch',
  'session-revoked',
  'not-linked',
] as const;
export type CommissionCachePurgeTrigger = (typeof COMMISSION_CACHE_PURGE_TRIGGERS)[number];

export const HR_COMMISSION_DECISION_NOTE_MAX = 1000;
export const HR_SELF_COMMISSION_PAGE_SIZE = 100;

const SIGNED_MONEY_RE = /^(-)?(\d{1,16})(?:\.(\d{1,2}))?$/;
const PCT_MILLI_RE = /^(-)?(\d{1,5})(?:\.(\d{1,3}))?$/;

const UNPAID_SETTLEMENT_STATES = new Set<HrCommissionSettlementState>([
  'unpaid',
  'overdue',
  'not_invoiced',
  'partly_paid',
]);

export type CommissionQueryClientPort = Pick<QueryClient, 'removeQueries'> &
  Partial<Pick<QueryClient, 'cancelQueries'>>;

export function hrSelfCommissionScopeKey(
  serverUrl: string,
  orgSlug: string,
): readonly ['hr', 'self-commission', string, string] {
  return ['hr', 'self-commission', serverUrl, orgSlug] as const;
}

export function hrSelfCommissionQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  periodMonth: string,
  status = '',
): readonly ['hr', 'self-commission', string, string, string, string, string] {
  return ['hr', 'self-commission', serverUrl, orgSlug, userId ?? '', periodMonth, status] as const;
}

export function hrCommissionApprovalScopeKey(
  serverUrl: string,
  orgSlug: string,
): readonly ['hr', 'commission-approvals', string, string] {
  return ['hr', 'commission-approvals', serverUrl, orgSlug] as const;
}

export function hrCommissionApprovalQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  mode: 'manager' | 'owner',
  periodMonth: string,
  status = '',
  lineKind = '',
  departmentId = '',
): readonly [
  'hr',
  'commission-approvals',
  string,
  string,
  string,
  'manager' | 'owner',
  string,
  string,
  string,
  string,
] {
  return [
    'hr',
    'commission-approvals',
    serverUrl,
    orgSlug,
    userId ?? '',
    mode,
    periodMonth,
    status,
    lineKind,
    departmentId,
  ] as const;
}

function purgeQueryPrefix(qc: CommissionQueryClientPort, prefix: readonly string[]): void {
  qc.removeQueries({ queryKey: prefix });
  void Promise.resolve(qc.cancelQueries?.({ queryKey: prefix }))
    .catch(() => undefined)
    .finally(() => {
      qc.removeQueries({ queryKey: prefix });
    });
}

/**
 * Immediately cancels in-flight self commission queries and removes cached statement data.
 * Safe to invoke on all 5 purge triggers: tab leave, AppState inactive/background,
 * org switch, session lock/revocation, and not-linked revocation.
 */
export function purgeSelfCommissionQueries(qc: CommissionQueryClientPort): void {
  purgeQueryPrefix(qc, HR_SELF_COMMISSION_QUERY_PREFIX);
}

/**
 * Immediately cancels in-flight manager/owner commission approval queries and removes cached data.
 */
export function purgeCommissionApprovalQueries(qc: CommissionQueryClientPort): void {
  purgeQueryPrefix(qc, HR_COMMISSION_APPROVAL_QUERY_PREFIX);
}

/**
 * Purges self and (optionally) approval commission queries across the 5 lifecycle triggers.
 * When `trigger === 'not-linked'`, self-service commission queries are always purged while
 * unlinked manager/owner approval caches can optionally be preserved via `includeApproval`.
 */
export function purgeCommissionQueriesForTrigger(
  qc: CommissionQueryClientPort,
  trigger: CommissionCachePurgeTrigger,
  options?: { includeApproval?: boolean },
): void {
  purgeSelfCommissionQueries(qc);
  const shouldPurgeApproval = options?.includeApproval ?? trigger !== 'not-linked';
  if (shouldPurgeApproval) {
    purgeCommissionApprovalQueries(qc);
  }
}

export function canOwnerManageCommissionQueue(role: OrgRole): boolean {
  return role === 'owner' || role === 'admin';
}

/**
 * Auto-hides the rep self-service commission section for non-sales staff who have neither
 * an active commission plan nor any commission lines for the period.
 */
export function shouldShowSelfCommissionSection(
  data: HrSelfCommissionStatementListResult | null | undefined,
): boolean {
  if (!data) return false;
  return data.activePlan !== null || data.items.length > 0;
}

/**
 * Parses a canonical signed decimal money string (`^-?\d{1,16}(\.\d{1,2})?$`) into exact
 * BigInt minor units (x100) without ever converting through JS floating-point `number`.
 */
export function parseSignedMoneyToMinorUnits(raw: string | null | undefined): bigint | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = SIGNED_MONEY_RE.exec(trimmed);
  if (!match) return null;
  const negative = Boolean(match[1]);
  const intPart = match[2] ?? '0';
  const fracPart = `${match[3] ?? ''}00`.slice(0, 2);
  const abs = BigInt(intPart) * 100n + BigInt(fracPart);
  return negative ? -abs : abs;
}

/**
 * Parses a percentage string into exact BigInt milli-percent units (x1000),
 * e.g. `100` -> `100000n`, `33.333` -> `33333n`, with zero JS floating-point arithmetic.
 */
export function parsePctToMilliUnits(raw: string | null | undefined): bigint | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = PCT_MILLI_RE.exec(trimmed);
  if (!match) return null;
  const negative = Boolean(match[1]);
  const intPart = match[2] ?? '0';
  const fracPart = `${match[3] ?? ''}000`.slice(0, 3);
  const abs = BigInt(intPart) * 1000n + BigInt(fracPart);
  return negative ? -abs : abs;
}

export function isNonZeroMoney(raw: string | null | undefined): boolean {
  const units = parseSignedMoneyToMinorUnits(raw);
  return units !== null && units !== 0n;
}

export function isNegativeMoney(raw: string | null | undefined): boolean {
  const units = parseSignedMoneyToMinorUnits(raw);
  return units !== null && units < 0n;
}

export function formatCommissionMoney(
  raw: string | null | undefined,
  locale: Locale = 'vi',
  currency = 'VND',
): string {
  return formatHrMoney(raw, currency, locale);
}

export function formatCommissionPercent(
  raw: string | null | undefined,
  locale: Locale = 'vi',
): string {
  return formatDecimalString(raw, locale);
}

export function isProgressiveCommissionTier(
  tier: HrCommissionTierView,
): tier is Extract<HrCommissionTierView, { minVnd: string }> {
  return 'minVnd' in tier;
}

export interface CommissionLinePermissions {
  canApprove: boolean;
  canReject: boolean;
  isSelfOwnLine: boolean;
  isSelfCreated: boolean;
  isSelfBlocked: boolean;
  isSoleOwnerSelfAdvisory: boolean;
}

/**
 * Resolves UI approval and rejection guardrails matching server four-eyes rules:
 * - Only `draft` lines are actionable.
 * - For L1 department managers (`member`): self-approval on own line OR self-created line is
 *   strictly blocked, and self-rejection on own line (e.g. a clawback against themselves) is blocked.
 * - For `owner`/`admin`: server permits sole-owner self-approval when no other eligible reviewer
 *   exists, so controls stay available with an explicit advisory banner; multi-owner orgs still
 *   enforce `HR_SELF_APPROVAL_BLOCKED` server-side.
 */
export function resolveCommissionLinePermissions(
  item: Pick<HrCommissionStatementLineView, 'status' | 'employeeId' | 'createdBy'>,
  actor: {
    role: OrgRole;
    userId: string | null;
    selfEmployeeId?: string | null;
  },
): CommissionLinePermissions {
  if (item.status !== 'draft') {
    return {
      canApprove: false,
      canReject: false,
      isSelfOwnLine: false,
      isSelfCreated: false,
      isSelfBlocked: false,
      isSoleOwnerSelfAdvisory: false,
    };
  }
  if (actor.role === 'viewer') {
    return {
      canApprove: false,
      canReject: false,
      isSelfOwnLine: false,
      isSelfCreated: false,
      isSelfBlocked: false,
      isSoleOwnerSelfAdvisory: false,
    };
  }

  const isSelfOwnLine = Boolean(actor.selfEmployeeId && item.employeeId === actor.selfEmployeeId);
  const isSelfCreated = Boolean(actor.userId && item.createdBy === actor.userId);
  const isSelfRelated = isSelfOwnLine || isSelfCreated;

  if (canOwnerManageCommissionQueue(actor.role)) {
    return {
      canApprove: true,
      canReject: true,
      isSelfOwnLine,
      isSelfCreated,
      isSelfBlocked: false,
      isSoleOwnerSelfAdvisory: isSelfRelated,
    };
  }

  return {
    canApprove: !isSelfRelated,
    canReject: !isSelfOwnLine,
    isSelfOwnLine,
    isSelfCreated,
    isSelfBlocked: isSelfRelated,
    isSoleOwnerSelfAdvisory: false,
  };
}

// ============================================================================
// Error classification (mirrors Stage 39C server HR_COMMISSION_* & four-eyes codes)
// ============================================================================

export type CommissionFailureReason =
  | HrActionFailureReason
  | 'self-approval-blocked'
  | 'department-forbidden'
  | 'invalid-state'
  | 'later-line-exists'
  | 'payroll-run-frozen'
  | 'reject-note-required'
  | 'validation'
  | 'rate-limited';

export function classifyCommissionError(error: unknown): {
  reason: CommissionFailureReason;
  code: string | null;
  status: number | null;
  message: string;
} {
  const base = classifyHrActionError(error);
  if (
    base.reason === 'kernel-step-up' ||
    base.reason === 'auth' ||
    base.reason === 'module-disabled' ||
    base.reason === 'not-linked'
  ) {
    return base;
  }

  const { code, status, message } = readErrorCodeAndStatus(error);
  if (code === 'HR_SELF_APPROVAL_BLOCKED') {
    return { reason: 'self-approval-blocked', code, status, message };
  }
  if (code === 'HR_COMMISSION_DEPARTMENT_FORBIDDEN') {
    return { reason: 'department-forbidden', code, status, message };
  }
  if (code === 'HR_COMMISSION_LINE_NOT_FOUND' || code === 'HR_COMMISSION_PLAN_NOT_FOUND') {
    return { reason: 'not-found', code, status, message };
  }
  if (
    code === 'HR_COMMISSION_LATER_LINE_EXISTS' ||
    (code === 'HR_COMMISSION_INVALID_STATE' &&
      /HR_COMMISSION_LATER_LINE_EXISTS|cũ hơn|dòng mới hơn|later/i.test(message))
  ) {
    return { reason: 'later-line-exists', code, status, message };
  }
  if (code === 'HR_COMMISSION_INVALID_STATE') {
    return { reason: 'invalid-state', code, status, message };
  }
  if (code === 'HR_RUN_NOT_DRAFT') {
    return { reason: 'payroll-run-frozen', code, status, message };
  }
  if (code === 'HR_COMMISSION_EMPLOYEE_INACTIVE' || code === 'HR_EMPLOYEE_ERASED') {
    return { reason: 'employee-ended', code, status, message };
  }
  if (code === 'RATE_LIMITED' || status === 429) {
    return { reason: 'rate-limited', code, status, message };
  }
  if (code === 'VALIDATION' || status === 422) {
    return { reason: 'validation', code, status, message };
  }
  return base;
}

export function commissionFailureMessageKey(reason: CommissionFailureReason): MessageKey {
  switch (reason) {
    case 'self-approval-blocked':
      return 'hr.commission.error.selfApprovalBlocked';
    case 'department-forbidden':
      return 'hr.commission.error.departmentForbidden';
    case 'invalid-state':
      return 'hr.commission.error.invalidState';
    case 'later-line-exists':
      return 'hr.commission.error.laterLineExists';
    case 'payroll-run-frozen':
      return 'hr.commission.error.payrollRunFrozen';
    case 'reject-note-required':
      return 'hr.commission.approval.rejectNoteRequired';
    case 'validation':
      return 'hr.commission.error.validation';
    case 'rate-limited':
      return 'hr.commission.error.rateLimited';
    case 'refused':
      return 'hr.commission.error.generic';
    default:
      return hrFailureMessageKey(reason);
  }
}

// ============================================================================
// @ludy/client Input Builders (aligned with zHrSelfCommissionStatementList & friends)
// ============================================================================

function cleanOptionalId(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function cleanOptionalNote(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, HR_COMMISSION_DECISION_NOTE_MAX);
}

export function buildSelfCommissionListInput(params?: {
  periodMonth?: string | null;
  status?: HrCommissionLineStatus;
  cursor?: string | null;
  limit?: number;
}): Parameters<LudyClient['hr']['self']['commission']['statement']['list']>[0] {
  const periodMonth =
    params?.periodMonth && isValidYearMonth(params.periodMonth)
      ? params.periodMonth.trim()
      : undefined;
  const cursor = cleanOptionalId(params?.cursor);
  const limit =
    typeof params?.limit === 'number' && Number.isFinite(params.limit)
      ? Math.max(1, Math.min(200, Math.trunc(params.limit)))
      : HR_SELF_COMMISSION_PAGE_SIZE;
  return {
    ...(periodMonth ? { periodMonth } : {}),
    ...(params?.status ? { status: params.status } : {}),
    ...(cursor ? { cursor } : {}),
    limit,
  };
}

/**
 * Resolves the next keyset cursor for `useInfiniteQuery` over `hr.self.commission.statement.list`.
 */
export function nextSelfCommissionPageCursor(
  lastPage:
    | Pick<HrSelfCommissionStatementListResult, 'items' | 'hasMore' | 'nextCursor'>
    | null
    | undefined,
): string | undefined {
  if (!lastPage || !lastPage.hasMore || lastPage.items.length === 0) {
    return undefined;
  }
  const cursor = cleanOptionalId(lastPage.nextCursor);
  return cursor;
}

/**
 * Flattens paginated self-commission pages and deduplicates lines by id while preserving order.
 */
export function flattenSelfCommissionPages(
  pages: readonly (HrSelfCommissionStatementListResult | null | undefined)[] | undefined,
): HrCommissionStatementLineView[] {
  if (!pages || pages.length === 0) return [];
  const seen = new Set<string>();
  const merged: HrCommissionStatementLineView[] = [];
  for (const page of pages) {
    if (!page) continue;
    for (const item of page.items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      merged.push(item);
    }
  }
  return merged;
}

/**
 * Computes total matching line count across all statuses from a statement summary.
 */
export function countSelfCommissionTotalLines(
  summary: HrCommissionStatementSummary | null | undefined,
): number {
  if (!summary) return 0;
  return (
    summary.draftCount + summary.approvedCount + summary.rejectedCount + summary.cancelledCount
  );
}

/**
 * Determines whether the main list error banner should replace loaded self-commission pages.
 * Pagination ("Load more") failures are surfaced inline in the pagination footer instead so
 * previously loaded rows remain visible while the rep retries.
 */
export function shouldShowSelfCommissionListErrorBanner(params: {
  queryErrorReason: CommissionFailureReason | null;
  isFetchNextPageError: boolean;
}): boolean {
  return (
    params.queryErrorReason !== null &&
    params.queryErrorReason !== 'kernel-step-up' &&
    !params.isFetchNextPageError
  );
}

/**
 * Clears cached approval list data whenever the query transitions into an error state (for
 * example, a mid-session 403 revocation on refetch) so prior summary bars do not linger above
 * the access-denied banner.
 */
export function resolveCommissionApprovalVisibleData(query: {
  isError: boolean;
  data: HrCommissionStatementListResult | null | undefined;
}): HrCommissionStatementListResult | null {
  return query.isError ? null : (query.data ?? null);
}

/**
 * Classifies how `handleRequestLyBrief` should respond to an RPC failure.
 * Access-denied responses (`forbidden` / `department-forbidden`) must surface directly as an
 * authorization error rather than falling back to a local deterministic brief.
 */
export function resolveCommissionBriefFailureAction(
  reason: CommissionFailureReason,
): 'mfa-step-up' | 'revoke-scope' | 'access-denied' | 'deterministic-fallback' {
  if (reason === 'kernel-step-up') return 'mfa-step-up';
  if (reason === 'module-disabled' || reason === 'auth') return 'revoke-scope';
  if (reason === 'forbidden' || reason === 'department-forbidden') return 'access-denied';
  return 'deterministic-fallback';
}

export function buildCommissionApprovalListInput(params?: {
  legalEntityId?: string | null;
  periodMonth?: string | null;
  employeeId?: string | null;
  departmentId?: string | null;
  status?: HrCommissionLineStatus;
  lineKind?: HrCommissionLineKind;
  limit?: number;
}): Parameters<LudyClient['hr']['commission']['statement']['list']>[0] {
  const legalEntityId = cleanOptionalId(params?.legalEntityId);
  const periodMonth =
    params?.periodMonth && isValidYearMonth(params.periodMonth)
      ? params.periodMonth.trim()
      : undefined;
  const employeeId = cleanOptionalId(params?.employeeId);
  const departmentId = cleanOptionalId(params?.departmentId);
  const limit =
    typeof params?.limit === 'number' && Number.isFinite(params.limit)
      ? Math.max(1, Math.min(500, Math.trunc(params.limit)))
      : 200;
  return {
    ...(legalEntityId ? { legalEntityId } : {}),
    ...(periodMonth ? { periodMonth } : {}),
    ...(employeeId ? { employeeId } : {}),
    ...(departmentId ? { departmentId } : {}),
    ...(params?.status ? { status: params.status } : {}),
    ...(params?.lineKind ? { lineKind: params.lineKind } : {}),
    limit,
  };
}

export function buildCommissionApproveInput(
  lineId: string,
  decisionNote?: string | null,
):
  | {
      ok: true;
      payload: Parameters<LudyClient['hr']['commission']['statement']['approve']>[0];
    }
  | { ok: false; reason: 'not-found' } {
  const cleanId = lineId.trim();
  if (!cleanId) return { ok: false, reason: 'not-found' };
  const cleanNote = cleanOptionalNote(decisionNote);
  return {
    ok: true,
    payload: {
      lineId: cleanId,
      ...(cleanNote ? { decisionNote: cleanNote } : {}),
    },
  };
}

export function buildCommissionRejectInput(
  lineId: string,
  decisionNote: string | null | undefined,
):
  | {
      ok: true;
      payload: Parameters<LudyClient['hr']['commission']['statement']['reject']>[0];
    }
  | { ok: false; reason: 'not-found' | 'reject-note-required' } {
  const cleanId = lineId.trim();
  if (!cleanId) return { ok: false, reason: 'not-found' };
  const cleanNote = cleanOptionalNote(decisionNote);
  if (!cleanNote) return { ok: false, reason: 'reject-note-required' };
  return {
    ok: true,
    payload: {
      lineId: cleanId,
      decisionNote: cleanNote,
    },
  };
}

export function buildCommissionBriefInput(params: {
  legalEntityId?: string | null;
  periodMonth?: string | null;
  departmentId?: string | null;
  lang: Locale;
}): Parameters<LudyClient['hr']['commission']['brief']>[0] {
  const legalEntityId = cleanOptionalId(params.legalEntityId);
  const periodMonth =
    params.periodMonth && isValidYearMonth(params.periodMonth)
      ? params.periodMonth.trim()
      : undefined;
  const departmentId = cleanOptionalId(params.departmentId);
  return {
    ...(legalEntityId ? { legalEntityId } : {}),
    ...(periodMonth ? { periodMonth } : {}),
    ...(departmentId ? { departmentId } : {}),
    lang: params.lang === 'en' ? 'en' : 'vi',
  };
}

// ============================================================================
// Deterministic 3 Ly Checks (llmCost: 0) & 100% Deterministic AI-Off Fallback Brief
// ============================================================================

/**
 * Computes the 3 deterministic Stage 39C Ly risk checks locally from loaded lines at 0 AI cost:
 * 1. `unpaid_order_commission_risk`: draft/approved commission lines whose order settlement state
 *    is unpaid, overdue, not_invoiced, or partly_paid.
 * 2. `duplicate_or_cancelled_order_clawback`: draft clawback proposals pending review, active
 *    commission lines on cancelled orders without a clawback, or orders whose active split_pct
 *    exceeds 100% (using exact BigInt milli-percent arithmetic).
 * 3. `commission_pool_margin_spike`: baseline placeholder (`count: 0`, `severity: 'info'`) until
 *    the server brief supplies trailing-average comparison.
 */
export function buildDeterministicCommissionChecks(
  items: readonly HrCommissionStatementLineView[],
): HrCommissionDeterministicCheck[] {
  let unpaidCount = 0;
  let pendingClawbackCount = 0;
  const clawedBackSourceLineIds = new Set<string>();
  const splitSumByOrderId = new Map<string, bigint>();

  for (const item of items) {
    if (
      item.lineKind === 'clawback' &&
      (item.status === 'draft' || item.status === 'approved') &&
      item.clawbackOfLineId
    ) {
      clawedBackSourceLineIds.add(item.clawbackOfLineId);
    }
    if (item.lineKind === 'clawback' && item.status === 'draft') {
      pendingClawbackCount += 1;
    }
  }

  let cancelledWithoutClawbackCount = 0;
  for (const item of items) {
    if (item.lineKind !== 'commission') continue;
    if (item.status !== 'draft' && item.status !== 'approved') continue;

    if (UNPAID_SETTLEMENT_STATES.has(item.settlementState)) {
      unpaidCount += 1;
    }
    if (item.settlementState === 'cancelled' && !clawedBackSourceLineIds.has(item.id)) {
      cancelledWithoutClawbackCount += 1;
    }
    if (item.sourceOrderId) {
      const splitMilli = parsePctToMilliUnits(item.splitPct) ?? 0n;
      splitSumByOrderId.set(
        item.sourceOrderId,
        (splitSumByOrderId.get(item.sourceOrderId) ?? 0n) + splitMilli,
      );
    }
  }

  let overSplitOrderCount = 0;
  for (const totalSplitMilli of splitSumByOrderId.values()) {
    if (totalSplitMilli > 100_000n) {
      overSplitOrderCount += 1;
    }
  }

  const clawbackAndSplitCount =
    pendingClawbackCount + cancelledWithoutClawbackCount + overSplitOrderCount;

  return [
    {
      code: 'unpaid_order_commission_risk',
      severity: unpaidCount > 0 ? 'warn' : 'info',
      count: unpaidCount,
      llmCost: 0,
      summaryVi:
        unpaidCount > 0
          ? `${unpaidCount} dòng hoa hồng gắn với đơn hàng chưa thu đủ tiền.`
          : 'Không có dòng hoa hồng nào gắn đơn chưa thu đủ tiền.',
      summaryEn:
        unpaidCount > 0
          ? `${unpaidCount} commission line(s) are tied to unpaid or partially paid orders.`
          : 'No commission lines are tied to unpaid orders.',
    },
    {
      code: 'duplicate_or_cancelled_order_clawback',
      severity: clawbackAndSplitCount > 0 ? 'warn' : 'info',
      count: clawbackAndSplitCount,
      llmCost: 0,
      summaryVi:
        clawbackAndSplitCount > 0
          ? `${clawbackAndSplitCount} cảnh báo thu hồi, đơn hủy hoặc chia tỷ lệ vượt 100%.`
          : 'Không có cảnh báo thu hồi hoặc trùng tỷ lệ chia đơn hàng.',
      summaryEn:
        clawbackAndSplitCount > 0
          ? `${clawbackAndSplitCount} clawback, cancelled-order, or >100% split alert(s) need review.`
          : 'No clawback or split-over-100% anomalies detected.',
    },
    {
      code: 'commission_pool_margin_spike',
      severity: 'info',
      count: 0,
      llmCost: 0,
      summaryVi: 'Chưa ghi nhận biến động đột biến quỹ hoa hồng trong dữ liệu đang tải.',
      summaryEn: 'No commission pool spike flagged in the current snapshot.',
    },
  ];
}

export function buildDeterministicCommissionBrief(params: {
  legalEntityId: string;
  periodMonth: string;
  scope: 'org' | 'department';
  items: readonly HrCommissionStatementLineView[];
  summary: HrCommissionStatementSummary;
  locale: Locale;
  currency?: string | null;
  reason?: HrCommissionBriefAiReason;
}): HrCommissionBriefResult {
  const { legalEntityId, periodMonth, scope, items, summary, locale } = params;
  const currency = resolveHrCurrency(params.currency);
  const reason: HrCommissionBriefAiReason = params.reason ?? 'off';
  const checks = buildDeterministicCommissionChecks(items);
  const payableFmt = formatCommissionMoney(summary.payableCommissionVnd, locale, currency);
  const grossFmt = formatCommissionMoney(summary.grossCommissionVnd, locale, currency);
  const clawbackFmt = formatCommissionMoney(summary.totalClawbackVnd, locale, currency);
  const carryoverFmt = formatCommissionMoney(summary.carryoverClawbackVnd, locale, currency);
  const zeroFmt = formatCommissionMoney('0', locale, currency);

  const summaryText =
    locale === 'en'
      ? `Period ${periodMonth}: ${summary.draftCount} pending, ${summary.approvedCount} approved (${summary.unsyncedApprovedCount} unsynced). Payable ${payableFmt} (gross ${grossFmt}, clawback ${clawbackFmt}).`
      : `Kỳ ${periodMonth}: ${summary.draftCount} dòng chờ duyệt, ${summary.approvedCount} đã duyệt (${summary.unsyncedApprovedCount} chưa đồng bộ lương). Thực chi ${payableFmt} (gộp ${grossFmt}, thu hồi ${clawbackFmt}).`;

  const highlights: string[] = [];
  for (const check of checks) {
    if (check.count > 0) {
      highlights.push(locale === 'en' ? check.summaryEn : check.summaryVi);
    }
  }
  if (summary.art102FloorApplied) {
    highlights.push(
      locale === 'en'
        ? `Art. 102 ${zeroFmt} floor applied: ${carryoverFmt} clawback carries over without base-salary deduction.`
        : `Áp dụng sàn ${zeroFmt} Điều 102 BLLĐ: ${carryoverFmt} thu hồi chuyển kỳ sau, không trừ lương cơ bản.`,
    );
  }
  if (highlights.length === 0) {
    highlights.push(
      locale === 'en'
        ? 'No unpaid-order, cancelled-order, or split-over-100% risk flags detected.'
        : 'Chưa phát hiện cảnh báo đơn chưa thanh toán, đơn hủy hay tỷ lệ chia vượt 100%.',
    );
  }

  const nextActions: string[] = [];
  if (summary.draftCount > 0) {
    nextActions.push(
      locale === 'en'
        ? `Review and decide ${summary.draftCount} pending draft line(s) before payroll close.`
        : `Kiểm tra và duyệt ${summary.draftCount} dòng hoa hồng đang chờ trước khi chốt lương.`,
    );
  }
  if (summary.unsyncedApprovedCount > 0) {
    nextActions.push(
      locale === 'en'
        ? `Open Ludy web to sync ${summary.unsyncedApprovedCount} approved line(s) into the draft payroll run.`
        : `Mở Ludy web để đồng bộ ${summary.unsyncedApprovedCount} dòng đã duyệt sang bảng lương nháp.`,
    );
  }
  if (nextActions.length === 0) {
    nextActions.push(
      locale === 'en'
        ? 'All commission lines for this period are up to date.'
        : 'Các dòng hoa hồng kỳ này hiện đã được rà soát đầy đủ.',
    );
  }

  return {
    legalEntityId,
    periodMonth,
    scope,
    checks,
    summary: summaryText,
    highlights,
    nextActions,
    ai: { ok: false, reason },
    tainted: true,
    humanApprovalRequired: true,
  };
}

// ============================================================================
// Label & Badge Tone Mappers
// ============================================================================

export function commissionPresetMessageKey(preset: HrCommissionPresetKind): MessageKey {
  switch (preset) {
    case 'flat_rate':
      return 'hr.commission.preset.flat_rate';
    case 'progressive_tiers':
      return 'hr.commission.preset.progressive_tiers';
    case 'quota_attainment':
      return 'hr.commission.preset.quota_attainment';
  }
}

export function commissionRecognitionMessageKey(basis: HrCommissionRecognitionBasis): MessageKey {
  switch (basis) {
    case 'collected_131':
      return 'hr.commission.recognition.collected_131';
    case 'confirmed_order':
      return 'hr.commission.recognition.confirmed_order';
    case 'manual_batch':
      return 'hr.commission.recognition.manual_batch';
  }
}

export function commissionRevenueBasisMessageKey(basis: HrCommissionRevenueBasis): MessageKey {
  switch (basis) {
    case 'subtotal_ex_vat':
      return 'hr.commission.revenueBasis.subtotal_ex_vat';
    case 'total_incl_vat':
      return 'hr.commission.revenueBasis.total_incl_vat';
  }
}

export function commissionLineKindMessageKey(kind: HrCommissionLineKind): MessageKey {
  switch (kind) {
    case 'commission':
      return 'hr.commission.lineKind.commission';
    case 'clawback':
      return 'hr.commission.lineKind.clawback';
    case 'adjustment':
      return 'hr.commission.lineKind.adjustment';
  }
}

export function commissionLineKindBadgeTone(
  kind: HrCommissionLineKind,
): 'info' | 'warn' | 'danger' {
  if (kind === 'clawback') return 'danger';
  if (kind === 'adjustment') return 'warn';
  return 'info';
}

export function commissionSourceKindMessageKey(source: HrCommissionSourceKind): MessageKey {
  switch (source) {
    case 'crm_sales_order':
      return 'hr.commission.sourceKind.crm_sales_order';
    case 'manual_batch':
      return 'hr.commission.sourceKind.manual_batch';
  }
}

export function commissionSettlementMessageKey(state: HrCommissionSettlementState): MessageKey {
  switch (state) {
    case 'paid':
      return 'hr.commission.settlement.paid';
    case 'partly_paid':
      return 'hr.commission.settlement.partly_paid';
    case 'unpaid':
      return 'hr.commission.settlement.unpaid';
    case 'overdue':
      return 'hr.commission.settlement.overdue';
    case 'not_invoiced':
      return 'hr.commission.settlement.not_invoiced';
    case 'confirmed_order':
      return 'hr.commission.settlement.confirmed_order';
    case 'cancelled':
      return 'hr.commission.settlement.cancelled';
    case 'manual':
      return 'hr.commission.settlement.manual';
  }
}

export function commissionSettlementBadgeTone(
  state: HrCommissionSettlementState,
): 'success' | 'warn' | 'danger' | 'info' {
  switch (state) {
    case 'paid':
    case 'confirmed_order':
      return 'success';
    case 'partly_paid':
    case 'unpaid':
    case 'overdue':
    case 'not_invoiced':
      return 'warn';
    case 'cancelled':
      return 'danger';
    case 'manual':
      return 'info';
  }
}

export function commissionStatusMessageKey(status: HrCommissionLineStatus): MessageKey {
  switch (status) {
    case 'draft':
      return 'hr.commission.status.draft';
    case 'approved':
      return 'hr.commission.status.approved';
    case 'rejected':
      return 'hr.commission.status.rejected';
    case 'cancelled':
      return 'hr.commission.status.cancelled';
  }
}

export function commissionStatusBadgeTone(
  status: HrCommissionLineStatus,
): 'info' | 'warn' | 'success' | 'danger' {
  switch (status) {
    case 'draft':
      return 'warn';
    case 'approved':
      return 'success';
    case 'rejected':
      return 'danger';
    case 'cancelled':
      return 'info';
  }
}

export function commissionCheckCodeMessageKey(code: HrCommissionCheckCode): MessageKey {
  switch (code) {
    case 'unpaid_order_commission_risk':
      return 'hr.commission.ly.check.unpaid_order_commission_risk';
    case 'duplicate_or_cancelled_order_clawback':
      return 'hr.commission.ly.check.duplicate_or_cancelled_order_clawback';
    case 'commission_pool_margin_spike':
      return 'hr.commission.ly.check.commission_pool_margin_spike';
  }
}

export function commissionBriefAiReasonMessageKey(reason: HrCommissionBriefAiReason): MessageKey {
  switch (reason) {
    case 'ok':
      return 'hr.commission.ly.aiReason.ok';
    case 'off':
      return 'hr.commission.ly.aiReason.off';
    case 'budget':
      return 'hr.commission.ly.aiReason.budget';
    case 'rate_limited':
      return 'hr.commission.ly.aiReason.rate_limited';
    case 'refused':
      return 'hr.commission.ly.aiReason.refused';
    case 'unavailable':
      return 'hr.commission.ly.aiReason.unavailable';
  }
}
