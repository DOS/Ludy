// SPDX-License-Identifier: AGPL-3.0-only
// Pure TS models, salary-free branch summary projection, biometric-gated owner VND labor-cost
// extraction, and React Query scope/purge helpers for mobile multi-branch coverage (issue #9864).

import type { LudyClient } from '@ludy/client';
import type { QueryClient } from '@tanstack/react-query';
import { formatMoney, type Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  classifyHrActionError,
  vietnamTodayDate,
  type HrActionFailureReason,
} from './model.ts';
import { createPayslipGate } from './payslip-gate.ts';
import { addDaysToShiftDate, isValidShiftDate } from './shifts-model.ts';

export type HrBranchSummaryResult = Awaited<
  ReturnType<LudyClient['hr']['workLocations']['summary']>
>;
export type HrBranchSummaryItem = HrBranchSummaryResult['branches'][number];
export type HrBranchSummaryTotals = HrBranchSummaryResult['totals'];
export type HrBranchSummaryLaborCost = NonNullable<HrBranchSummaryTotals['laborCost']>;

export type HrShiftCoverageBranchGapsResult = Awaited<
  ReturnType<LudyClient['hr']['shifts']['coverage']['branchGaps']>
>;

export type SalaryFreeBranchSummaryItem = Omit<HrBranchSummaryItem, 'laborCost'>;
export type SalaryFreeBranchSummaryTotals = Omit<HrBranchSummaryTotals, 'laborCost'>;

export interface SalaryFreeBranchSummary {
  legalEntityId: string;
  dateFrom: string;
  dateTo: string;
  branches: SalaryFreeBranchSummaryItem[];
  totals: SalaryFreeBranchSummaryTotals;
}

export interface OwnerBranchLaborCostItem {
  workLocationId: string;
  workLocationCode: string;
  workLocationName: string;
  laborCost: HrBranchSummaryLaborCost;
}

export interface OwnerBranchLaborCostSummary {
  legalEntityId: string;
  dateFrom: string;
  dateTo: string;
  totals: HrBranchSummaryLaborCost;
  branches: OwnerBranchLaborCostItem[];
}

export type BranchCoverageFailureReason = HrActionFailureReason | 'rate-limited';

export const HR_OPS_BRANCH_COST_QUERY_PREFIX = ['hr', 'ops-branch-cost'] as const;

type BranchCostQueryClientPort = Pick<QueryClient, 'removeQueries'> &
  Partial<Pick<QueryClient, 'cancelQueries'>>;

export function purgeOpsBranchCostQueries(qc: BranchCostQueryClientPort): void {
  qc.removeQueries({ queryKey: HR_OPS_BRANCH_COST_QUERY_PREFIX });
  void Promise.resolve(qc.cancelQueries?.({ queryKey: HR_OPS_BRANCH_COST_QUERY_PREFIX }))
    .catch(() => undefined)
    .finally(() => {
      qc.removeQueries({ queryKey: HR_OPS_BRANCH_COST_QUERY_PREFIX });
    });
}

export function createBranchCostGate(deps: {
  authenticate: (prompt: string) => Promise<boolean>;
  level?: () => Promise<'none' | 'passcode' | 'biometric'>;
  purgeQueries: () => void;
  isScopeActive?: () => boolean;
}) {
  return createPayslipGate(deps);
}

export function hrTeamBranchSummaryScopeKey(
  serverUrl: string,
  orgSlug: string,
): readonly ['hr', 'team-branch-summary', string, string] {
  return ['hr', 'team-branch-summary', serverUrl, orgSlug] as const;
}

export function hrTeamBranchSummaryQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  dateFrom: string,
  dateTo: string,
): readonly ['hr', 'team-branch-summary', string, string, string, string, string] {
  return ['hr', 'team-branch-summary', serverUrl, orgSlug, userId ?? '', dateFrom, dateTo] as const;
}

export function hrTeamBranchGapsScopeKey(
  serverUrl: string,
  orgSlug: string,
): readonly ['hr', 'team-branch-gaps', string, string] {
  return ['hr', 'team-branch-gaps', serverUrl, orgSlug] as const;
}

export function hrTeamBranchGapsQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  dateFrom: string,
  dateTo: string,
  departmentId: string,
): readonly ['hr', 'team-branch-gaps', string, string, string, string, string, string] {
  return [
    'hr',
    'team-branch-gaps',
    serverUrl,
    orgSlug,
    userId ?? '',
    dateFrom,
    dateTo,
    departmentId,
  ] as const;
}

export function hrOpsBranchSummaryScopeKey(
  serverUrl: string,
  orgSlug: string,
): readonly ['hr', 'ops-branch-summary', string, string] {
  return ['hr', 'ops-branch-summary', serverUrl, orgSlug] as const;
}

export function hrOpsBranchSummaryQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  dateFrom: string,
  dateTo: string,
): readonly ['hr', 'ops-branch-summary', string, string, string, string, string] {
  return ['hr', 'ops-branch-summary', serverUrl, orgSlug, userId ?? '', dateFrom, dateTo] as const;
}

export function hrOpsBranchGapsScopeKey(
  serverUrl: string,
  orgSlug: string,
): readonly ['hr', 'ops-branch-gaps', string, string] {
  return ['hr', 'ops-branch-gaps', serverUrl, orgSlug] as const;
}

export function hrOpsBranchGapsQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  dateFrom: string,
  dateTo: string,
): readonly ['hr', 'ops-branch-gaps', string, string, string, string, string] {
  return ['hr', 'ops-branch-gaps', serverUrl, orgSlug, userId ?? '', dateFrom, dateTo] as const;
}

export function hrOpsBranchCostQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  dateFrom: string,
  dateTo: string,
): readonly ['hr', 'ops-branch-cost', string, string, string, string, string] {
  return ['hr', 'ops-branch-cost', serverUrl, orgSlug, userId ?? '', dateFrom, dateTo] as const;
}

export function canViewOwnerBranchLaborCost(role: OrgRole): boolean {
  return role === 'owner' || role === 'admin';
}

export function currentBranchCoverageWindow(now: Date = new Date()): {
  dateFrom: string;
  dateTo: string;
} {
  const dateFrom = vietnamTodayDate(now);
  return {
    dateFrom,
    dateTo: addDaysToShiftDate(dateFrom, 6),
  };
}

export function buildBranchSummaryInput(params?: {
  legalEntityId?: string | null;
  workLocationId?: string | null;
  dateFrom?: string | null;
  dateTo?: string | null;
}): Parameters<LudyClient['hr']['workLocations']['summary']>[0] {
  const legalEntityId = params?.legalEntityId?.trim();
  const workLocationId = params?.workLocationId?.trim();
  const dateFrom = params?.dateFrom?.trim();
  const dateTo = params?.dateTo?.trim();
  const hasValidRange =
    Boolean(dateFrom && dateTo && isValidShiftDate(dateFrom) && isValidShiftDate(dateTo)) &&
    (dateFrom as string) <= (dateTo as string);

  return {
    ...(legalEntityId ? { legalEntityId } : {}),
    ...(workLocationId ? { workLocationId } : {}),
    ...(hasValidRange ? { dateFrom, dateTo } : {}),
  };
}

export function buildBranchGapsInput(params?: {
  legalEntityId?: string | null;
  workLocationId?: string | null;
  departmentId?: string | null;
  dateFrom?: string | null;
  dateTo?: string | null;
  includeCandidates?: boolean;
}): Parameters<LudyClient['hr']['shifts']['coverage']['branchGaps']>[0] {
  const legalEntityId = params?.legalEntityId?.trim();
  const workLocationId = params?.workLocationId?.trim();
  const departmentId = params?.departmentId?.trim();
  const dateFrom = params?.dateFrom?.trim();
  const dateTo = params?.dateTo?.trim();
  const hasValidRange =
    Boolean(dateFrom && dateTo && isValidShiftDate(dateFrom) && isValidShiftDate(dateTo)) &&
    (dateFrom as string) <= (dateTo as string);

  return {
    ...(legalEntityId ? { legalEntityId } : {}),
    ...(workLocationId ? { workLocationId } : {}),
    ...(departmentId ? { departmentId } : {}),
    ...(hasValidRange ? { dateFrom, dateTo } : {}),
    includeCandidates: params?.includeCandidates ?? false,
  };
}

/**
 * Projects an `hr.workLocations.summary` payload into a strictly salary-free summary object.
 * Deliberately copies only operational staffing/attendance fields so VND labor cost never enters
 * manager views or unlocked React Query cache entries.
 */
export function toSalaryFreeBranchSummary(raw: HrBranchSummaryResult): SalaryFreeBranchSummary {
  return {
    legalEntityId: raw.legalEntityId,
    dateFrom: raw.dateFrom,
    dateTo: raw.dateTo,
    branches: raw.branches.map((branch) => ({
      workLocationId: branch.workLocationId,
      workLocationCode: branch.workLocationCode,
      workLocationName: branch.workLocationName,
      managerUserId: branch.managerUserId,
      scheduledShifts: branch.scheduledShifts,
      targetHeadcountTotal: branch.targetHeadcountTotal,
      coveragePercent: branch.coveragePercent,
      understaffedCount: branch.understaffedCount,
      criticalUnderstaffedCount: branch.criticalUnderstaffedCount,
      workedHours: branch.workedHours,
      lateCount: branch.lateCount,
      earlyLeaveCount: branch.earlyLeaveCount,
      missingCheckoutCount: branch.missingCheckoutCount,
      outOfZoneCount: branch.outOfZoneCount,
      overtimeHours: branch.overtimeHours,
      otCapAlertCount: branch.otCapAlertCount,
      floaterHoursLent: branch.floaterHoursLent,
      floaterHoursBorrowed: branch.floaterHoursBorrowed,
    })),
    totals: {
      scheduledShifts: raw.totals.scheduledShifts,
      targetHeadcountTotal: raw.totals.targetHeadcountTotal,
      coveragePercent: raw.totals.coveragePercent,
      understaffedCount: raw.totals.understaffedCount,
      criticalUnderstaffedCount: raw.totals.criticalUnderstaffedCount,
      workedHours: raw.totals.workedHours,
      lateCount: raw.totals.lateCount,
      earlyLeaveCount: raw.totals.earlyLeaveCount,
      missingCheckoutCount: raw.totals.missingCheckoutCount,
      outOfZoneCount: raw.totals.outOfZoneCount,
      overtimeHours: raw.totals.overtimeHours,
      otCapAlertCount: raw.totals.otCapAlertCount,
      floaterHoursLent: raw.totals.floaterHoursLent,
      floaterHoursBorrowed: raw.totals.floaterHoursBorrowed,
    },
  };
}

/**
 * Extracts owner/admin-only VND labor cost figures from `hr.workLocations.summary`.
 * Returns `null` for any non-admin role or whenever the server omitted labor cost.
 */
export function extractOwnerBranchLaborCost(
  raw: HrBranchSummaryResult,
  role: OrgRole,
): OwnerBranchLaborCostSummary | null {
  if (!canViewOwnerBranchLaborCost(role)) return null;
  if (!raw.includesLaborCost || !raw.totals.laborCost) return null;

  const branches: OwnerBranchLaborCostItem[] = [];
  for (const branch of raw.branches) {
    if (!branch.laborCost) continue;
    branches.push({
      workLocationId: branch.workLocationId,
      workLocationCode: branch.workLocationCode,
      workLocationName: branch.workLocationName,
      laborCost: branch.laborCost,
    });
  }

  return {
    legalEntityId: raw.legalEntityId,
    dateFrom: raw.dateFrom,
    dateTo: raw.dateTo,
    totals: raw.totals.laborCost,
    branches,
  };
}

export function formatBranchCoveragePct(pct: number, locale: Locale): string {
  const safe = Number.isFinite(pct) ? Math.min(100, Math.max(0, pct)) : 0;
  const roundedTenths = Math.round(safe * 10);
  const whole = Math.floor(roundedTenths / 10);
  const rem = roundedTenths % 10;
  if (rem === 0) return `${whole}%`;
  const decimalSep = locale === 'vi' ? ',' : '.';
  return `${whole}${decimalSep}${rem}%`;
}

export function formatBranchDecimalHours(raw: string | null | undefined, locale: Locale): string {
  const formatted = formatMoney(raw, null, locale);
  return formatted.length > 0 ? formatted : '0';
}

export function formatBranchLaborVnd(
  raw: string | null | undefined,
  locale: Locale,
  currency = 'VND',
): string {
  const code = currency.trim().toUpperCase() || 'VND';
  const formatted = formatMoney(raw, code, locale);
  return formatted.length > 0 ? formatted : formatMoney('0', code, locale);
}

export function branchCoverageTone(params: {
  coveragePercent: number | null;
  criticalUnderstaffedCount: number;
  understaffedCount: number;
}): 'success' | 'warn' | 'danger' {
  if (
    params.criticalUnderstaffedCount > 0 ||
    (typeof params.coveragePercent === 'number' && params.coveragePercent < 80)
  ) {
    return 'danger';
  }
  if (
    params.understaffedCount > 0 ||
    (typeof params.coveragePercent === 'number' && params.coveragePercent < 95)
  ) {
    return 'warn';
  }
  return 'success';
}

export function classifyBranchCoverageError(error: unknown): {
  reason: BranchCoverageFailureReason;
  code: string | null;
  status: number | null;
  message: string;
} {
  const base = classifyHrActionError(error);
  if (base.code === 'RATE_LIMITED' || base.status === 429) {
    return {
      reason: 'rate-limited',
      code: base.code,
      status: base.status,
      message: base.message,
    };
  }
  return base;
}
