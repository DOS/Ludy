// SPDX-License-Identifier: AGPL-3.0-only
// Pure TS models, RBAC gating, biometric gate factory, exact BigInt decimal-string helpers,
// 5-trigger cache purge helpers, salary-isolated headcount slot projection, @ludy/client input
// builders, error classifiers, and 100% deterministic Ly checks/fallback brief for Stage 39D (#11138).

import type { LudyClient } from '@ludy/client';
import type { QueryClient } from '@tanstack/react-query';
import type { MessageKey } from '../../i18n.ts';
import { formatMoney, type Locale } from '../approvals/format.ts';
import { readErrorCodeAndStatus } from '../approvals/model.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  formatHrMoneyOrZero,
  isGlobalHrPack,
  normalizeHrCurrency,
  resolveHrCurrency,
  type HrLocalizationPack,
} from './currency.ts';
import {
  classifyHrActionError,
  formatDecimalString,
  hrFailureMessageKey,
  type HrActionFailureReason,
} from './model.ts';
import { createPayrollCloseGate } from './payroll-close-model.ts';

export type HrBudgetForecastInput = Parameters<LudyClient['hr']['budget']['forecast']['get']>[0];
export type HrBudgetForecastResult = Awaited<
  ReturnType<LudyClient['hr']['budget']['forecast']['get']>
>;
export type HrBudgetHorizonMonths = HrBudgetForecastResult['horizonMonths'];
export type HrBudgetScopeVariance = HrBudgetForecastResult['currentMonthVariance'];
export type HrBudgetVarianceStatus = HrBudgetScopeVariance['status'];
export type HrBudgetActualSource = HrBudgetScopeVariance['actualSource'];
export type HrBudgetRevenueBridge = HrBudgetForecastResult['revenueBridge'];
export type HrBudgetRevenueSource = HrBudgetRevenueBridge['revenueSource'];
export type HrBudgetCashCliffMarker = HrBudgetForecastResult['cashCliffs60d'][number];
export type HrBudgetCliffReason = HrBudgetCashCliffMarker['reasons'][number];
export type HrBudgetDeterministicCheck = HrBudgetForecastResult['checks'][number];
export type HrBudgetCheckCode = HrBudgetDeterministicCheck['code'];

export type HrBudgetBriefInput = Parameters<LudyClient['hr']['budget']['brief']>[0];
export type HrBudgetBriefResult = Awaited<ReturnType<LudyClient['hr']['budget']['brief']>>;
export type HrBudgetBriefAiReason = HrBudgetBriefResult['ai']['reason'];

export type HrHeadcountSlotListInput = Parameters<
  LudyClient['hr']['budget']['headcount']['slots']
>[0];
export type HrHeadcountSlotListResult = Awaited<
  ReturnType<LudyClient['hr']['budget']['headcount']['slots']>
>;
export type HrHeadcountSlotView = HrHeadcountSlotListResult['slots'][number];

export const HR_BUDGET_HORIZON_OPTIONS = [3, 6, 12] as const satisfies readonly HrBudgetHorizonMonths[];
export const HR_BUDGET_DEFAULT_HORIZON: HrBudgetHorizonMonths = 6;

export const HR_BUDGET_CHECK_CODES = [
  'budget_overrun',
  'payroll_revenue_ratio_spike',
  'cash_cliff_60d',
] as const satisfies readonly HrBudgetCheckCode[];

export const HR_BUDGET_FORECAST_QUERY_PREFIX = ['hr', 'budget-forecast'] as const;
export const HR_HEADCOUNT_SLOTS_QUERY_PREFIX = ['hr', 'headcount-slots'] as const;

export const BUDGET_CACHE_PURGE_TRIGGERS = [
  'tab-leave',
  'app-background',
  'org-switch',
  'session-revoked',
  'not-linked',
] as const;
export type BudgetCachePurgeTrigger = (typeof BUDGET_CACHE_PURGE_TRIGGERS)[number];

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const SIGNED_DECIMAL_RE = /^(-)?(\d{1,18})(?:\.(\d{1,6}))?$/;
const FISCAL_YEAR_MIN = 2020;
const FISCAL_YEAR_MAX = 2100;

export type BudgetQueryClientPort = Pick<QueryClient, 'removeQueries'> &
  Partial<Pick<QueryClient, 'cancelQueries'>>;

/**
 * Strictly gates HrBudgetForecastCard and its payroll-money RPCs to organization owners and admins.
 * Never rendered or queried for member or viewer roles.
 */
export function canViewBudgetForecast(role: OrgRole): boolean {
  return role === 'owner' || role === 'admin';
}

/**
 * Gates HrHeadcountSlotsCard visibility on non-viewer staff (server strictly enforces owner/admin
 * or active L1 department / branch manager scope and returns 403 for non-managers).
 */
export function canViewHeadcountSlots(role: OrgRole): boolean {
  return role !== 'viewer';
}

export function hrBudgetForecastScopeKey(
  serverUrl: string,
  orgSlug: string,
): readonly ['hr', 'budget-forecast', string, string] {
  return ['hr', 'budget-forecast', serverUrl, orgSlug] as const;
}

export function hrBudgetForecastQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  horizonMonths: HrBudgetHorizonMonths,
  startMonth = '',
  legalEntityId = '',
): readonly ['hr', 'budget-forecast', string, string, string, HrBudgetHorizonMonths, string, string] {
  return [
    'hr',
    'budget-forecast',
    serverUrl,
    orgSlug,
    userId ?? '',
    horizonMonths,
    startMonth,
    legalEntityId,
  ] as const;
}

export function hrHeadcountSlotsScopeKey(
  serverUrl: string,
  orgSlug: string,
): readonly ['hr', 'headcount-slots', string, string] {
  return ['hr', 'headcount-slots', serverUrl, orgSlug] as const;
}

export function hrHeadcountSlotsQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  fiscalYear = 0,
  legalEntityId = '',
): readonly ['hr', 'headcount-slots', string, string, string, number, string] {
  return [
    'hr',
    'headcount-slots',
    serverUrl,
    orgSlug,
    userId ?? '',
    fiscalYear,
    legalEntityId,
  ] as const;
}

function purgeQueryPrefix(qc: BudgetQueryClientPort, prefix: readonly string[]): void {
  qc.removeQueries({ queryKey: prefix });
  void Promise.resolve(qc.cancelQueries?.({ queryKey: prefix }))
    .catch(() => undefined)
    .finally(() => {
      qc.removeQueries({ queryKey: prefix });
    });
}

/**
 * Immediately cancels in-flight budget forecast queries and removes all cached payroll money data.
 */
export function purgeBudgetForecastQueries(qc: BudgetQueryClientPort): void {
  purgeQueryPrefix(qc, HR_BUDGET_FORECAST_QUERY_PREFIX);
}

/**
 * Immediately cancels in-flight headcount-slot queries and removes cached manager slot data.
 */
export function purgeHeadcountSlotsQueries(qc: BudgetQueryClientPort): void {
  purgeQueryPrefix(qc, HR_HEADCOUNT_SLOTS_QUERY_PREFIX);
}

/**
 * Purges both ['hr', 'budget-forecast'] and ['hr', 'headcount-slots'] caches across all 5 triggers:
 * tab-leave, app-background (inactive/background), org-switch, session-revoked, and not-linked.
 */
export function purgeBudgetQueriesForTrigger(
  qc: BudgetQueryClientPort,
  _trigger: BudgetCachePurgeTrigger,
): void {
  purgeBudgetForecastQueries(qc);
  purgeHeadcountSlotsQueries(qc);
}

/**
 * Reuses createPayrollCloseGate discipline to protect payroll budget VND totals behind device
 * biometric / passcode authentication with automatic cache purge on lock, hide, or lifecycle leave.
 */
export function createBudgetForecastGate(deps: {
  authenticate: (prompt: string) => Promise<boolean>;
  level?: () => Promise<'none' | 'passcode' | 'biometric'>;
  purgeQueries: () => void;
  isScopeActive?: () => boolean;
}) {
  return createPayrollCloseGate(deps);
}

export type BudgetForecastFailureReason =
  | HrActionFailureReason
  | 'validation'
  | 'rate-limited';

export function classifyBudgetForecastError(error: unknown): {
  reason: BudgetForecastFailureReason;
  code: string | null;
  status: number | null;
  message: string;
} {
  const base = classifyHrActionError(error);
  if (
    base.reason === 'kernel-step-up' ||
    base.reason === 'auth' ||
    base.reason === 'module-disabled' ||
    base.reason === 'forbidden'
  ) {
    return base;
  }
  const { code, status, message } = readErrorCodeAndStatus(error);
  if (code === 'RATE_LIMITED' || status === 429) {
    return { reason: 'rate-limited', code, status, message };
  }
  if (code === 'VALIDATION' || status === 422) {
    return { reason: 'validation', code, status, message };
  }
  return base;
}

export function budgetForecastFailureMessageKey(reason: BudgetForecastFailureReason): MessageKey {
  switch (reason) {
    case 'forbidden':
      return 'hr.ops.budget.error.forbidden';
    case 'validation':
      return 'hr.ops.budget.error.validation';
    case 'rate-limited':
      return 'hr.ops.budget.error.rateLimited';
    case 'refused':
      return 'hr.ops.budget.error.generic';
    default:
      return hrFailureMessageKey(reason);
  }
}

export function headcountSlotsFailureMessageKey(reason: BudgetForecastFailureReason): MessageKey {
  switch (reason) {
    case 'forbidden':
      return 'hr.team.headcountSlots.error.forbidden';
    case 'rate-limited':
      return 'hr.team.headcountSlots.error.rateLimited';
    case 'refused':
    case 'validation':
      return 'hr.team.headcountSlots.error.generic';
    default:
      return hrFailureMessageKey(reason);
  }
}

function cleanOptionalId(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function cleanOptionalMonth(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  return MONTH_RE.test(trimmed) ? trimmed : undefined;
}

export function normalizeBudgetHorizon(
  raw: number | null | undefined,
): HrBudgetHorizonMonths {
  if (raw === 3 || raw === 6 || raw === 12) return raw;
  return HR_BUDGET_DEFAULT_HORIZON;
}

export function buildHrBudgetForecastInput(params?: {
  legalEntityId?: string | null;
  startMonth?: string | null;
  horizonMonths?: HrBudgetHorizonMonths | number | null;
}): HrBudgetForecastInput {
  const legalEntityId = cleanOptionalId(params?.legalEntityId);
  const startMonth = cleanOptionalMonth(params?.startMonth);
  const horizonMonths = normalizeBudgetHorizon(params?.horizonMonths);
  return {
    ...(legalEntityId ? { legalEntityId } : {}),
    ...(startMonth ? { startMonth } : {}),
    horizonMonths,
  };
}

export function buildHrBudgetBriefInput(params: {
  legalEntityId?: string | null;
  startMonth?: string | null;
  horizonMonths?: HrBudgetHorizonMonths | number | null;
  lang: Locale;
}): HrBudgetBriefInput {
  const legalEntityId = cleanOptionalId(params.legalEntityId);
  const startMonth = cleanOptionalMonth(params.startMonth);
  const horizonMonths = normalizeBudgetHorizon(params.horizonMonths);
  const lang: Locale = params.lang === 'en' ? 'en' : 'vi';
  return {
    ...(legalEntityId ? { legalEntityId } : {}),
    ...(startMonth ? { startMonth } : {}),
    horizonMonths,
    lang,
  };
}

export function buildHrHeadcountSlotsInput(params?: {
  legalEntityId?: string | null;
  fiscalYear?: number | null;
}): HrHeadcountSlotListInput {
  const legalEntityId = cleanOptionalId(params?.legalEntityId);
  const rawYear = params?.fiscalYear;
  const fiscalYear =
    typeof rawYear === 'number' &&
    Number.isInteger(rawYear) &&
    rawYear >= FISCAL_YEAR_MIN &&
    rawYear <= FISCAL_YEAR_MAX
      ? rawYear
      : undefined;
  return {
    ...(legalEntityId ? { legalEntityId } : {}),
    ...(fiscalYear !== undefined ? { fiscalYear } : {}),
  };
}

/**
 * Defensively projects hr.budget.headcount.slots payload to strictly non-monetary fields only,
 * ensuring zero VND, salary, or budget-cap fields can ever enter manager caches or UI state.
 */
export function toSalaryIsolatedHeadcountSlots(
  raw: HrHeadcountSlotListResult,
): HrHeadcountSlotListResult {
  return {
    legalEntityId: raw.legalEntityId,
    fiscalYear: raw.fiscalYear,
    scopeRole: raw.scopeRole,
    totalApprovedHeadcount: raw.totalApprovedHeadcount,
    slots: raw.slots.map((slot) => ({
      id: slot.id,
      legalEntityId: slot.legalEntityId,
      fiscalYear: slot.fiscalYear,
      scopeType: slot.scopeType,
      departmentId: slot.departmentId,
      departmentName: slot.departmentName,
      workLocationId: slot.workLocationId,
      workLocationName: slot.workLocationName,
      roleTitle: slot.roleTitle,
      approvedHeadcount: slot.approvedHeadcount,
      activeHeadcount: slot.activeHeadcount,
      openJobOpeningCount: slot.openJobOpeningCount,
      remainingSlots: slot.remainingSlots,
      plannedStartMonth: slot.plannedStartMonth,
      status: slot.status,
    })),
  };
}

/**
 * Parses a signed decimal string into exact BigInt micro-units (x1_000_000) without JS floats.
 */
export function parseSignedDecimalMicroUnits(raw: string | null | undefined): bigint | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = SIGNED_DECIMAL_RE.exec(trimmed);
  if (!match) return null;
  const negative = Boolean(match[1]);
  const intPart = match[2] ?? '0';
  const fracPart = `${match[3] ?? ''}000000`.slice(0, 6);
  const abs = BigInt(intPart) * 1_000_000n + BigInt(fracPart);
  return negative ? -abs : abs;
}

export function isNonZeroDecimal(raw: string | null | undefined): boolean {
  const units = parseSignedDecimalMicroUnits(raw);
  return units !== null && units !== 0n;
}

export function isPositiveDecimal(raw: string | null | undefined): boolean {
  const units = parseSignedDecimalMicroUnits(raw);
  return units !== null && units > 0n;
}

export function isNegativeDecimal(raw: string | null | undefined): boolean {
  const units = parseSignedDecimalMicroUnits(raw);
  return units !== null && units < 0n;
}

export function formatBudgetVnd(
  raw: string | null | undefined,
  locale: Locale = 'vi',
  currency = 'VND',
): string {
  const code = normalizeHrCurrency(currency);
  if (code === 'VND') {
    const formatted = formatMoney(raw, 'VND', locale);
    return formatted || formatMoney('0', 'VND', locale);
  }
  return formatHrMoneyOrZero(raw, code, locale);
}

/**
 * Hides Vietnam-only Tet 13th-month cliff tags for Global Mode organizations.
 */
export function filterBudgetCliffReasonsForPack(
  reasons: readonly HrBudgetCliffReason[],
  pack: HrLocalizationPack,
): HrBudgetCliffReason[] {
  if (isGlobalHrPack(pack)) {
    return reasons.filter((reason) => reason !== 'tet_payout');
  }
  return [...reasons];
}

/**
 * Hides the Vietnam-only Tet payout cliff total callout for Global Mode organizations.
 */
export function shouldShowTetCliffCallout(
  totalTetPayoutCliffVnd: string | null | undefined,
  pack: HrLocalizationPack,
): boolean {
  if (isGlobalHrPack(pack)) return false;
  return isNonZeroDecimal(totalTetPayoutCliffVnd);
}

export function formatUnsignedBudgetVnd(
  raw: string | null | undefined,
  locale: Locale = 'vi',
  currency = 'VND',
): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  const unsigned = trimmed.startsWith('-') ? trimmed.slice(1) : trimmed;
  return formatBudgetVnd(unsigned, locale, currency);
}

export function formatSignedBudgetVnd(
  raw: string | null | undefined,
  locale: Locale = 'vi',
  currency = 'VND',
): string {
  const formatted = formatBudgetVnd(raw, locale, currency);
  if (isPositiveDecimal(raw)) {
    return `+${formatted}`;
  }
  return formatted;
}

export function formatBudgetDecimal(raw: string | null | undefined, locale: Locale = 'vi'): string {
  const formatted = formatDecimalString(raw, locale);
  return formatted || '0';
}

export function formatSignedBudgetDecimal(
  raw: string | null | undefined,
  locale: Locale = 'vi',
): string {
  const formatted = formatBudgetDecimal(raw, locale);
  if (isPositiveDecimal(raw)) {
    return `+${formatted}`;
  }
  return formatted;
}

function isConfiguredScopeVarianceRow(row: HrBudgetScopeVariance): boolean {
  return (
    row.budgetCapVnd !== null ||
    row.activeHeadcount > 0 ||
    row.committedOfferHeadcount > 0 ||
    row.approvedHeadcount > 0 ||
    isNonZeroDecimal(row.actualPayrollVnd) ||
    isNonZeroDecimal(row.totalForecastVnd)
  );
}

/**
 * Auto-hides empty or unconfigured department rows when the org has no departments configured.
 */
export function getVisibleDepartmentSplits(
  forecast: Pick<HrBudgetForecastResult, 'hasDepartments' | 'departmentSplits'>,
): HrBudgetScopeVariance[] {
  if (!forecast.hasDepartments || forecast.departmentSplits.length === 0) return [];
  return forecast.departmentSplits.filter(isConfiguredScopeVarianceRow);
}

/**
 * Auto-hides empty or unconfigured branch rows when the org has no work locations configured.
 */
export function getVisibleBranchSplits(
  forecast: Pick<HrBudgetForecastResult, 'hasBranches' | 'branchSplits'>,
): HrBudgetScopeVariance[] {
  if (!forecast.hasBranches || forecast.branchSplits.length === 0) return [];
  return forecast.branchSplits.filter(isConfiguredScopeVarianceRow);
}

export function budgetVarianceStatusTone(
  status: HrBudgetVarianceStatus,
): 'success' | 'warn' | 'danger' | 'info' {
  switch (status) {
    case 'over_budget':
      return 'danger';
    case 'near_cap':
      return 'warn';
    case 'within_budget':
      return 'success';
    case 'no_budget':
      return 'info';
  }
}

export function budgetVarianceStatusMessageKey(status: HrBudgetVarianceStatus): MessageKey {
  switch (status) {
    case 'within_budget':
      return 'hr.ops.budget.variance.status.within_budget';
    case 'near_cap':
      return 'hr.ops.budget.variance.status.near_cap';
    case 'over_budget':
      return 'hr.ops.budget.variance.status.over_budget';
    case 'no_budget':
      return 'hr.ops.budget.variance.status.no_budget';
  }
}

export function budgetActualSourceMessageKey(source: HrBudgetActualSource): MessageKey {
  switch (source) {
    case 'locked_run':
      return 'hr.ops.budget.variance.actualSource.locked_run';
    case 'draft_run':
      return 'hr.ops.budget.variance.actualSource.draft_run';
    case 'active_run_rate':
      return 'hr.ops.budget.variance.actualSource.active_run_rate';
  }
}

export function budgetRevenueSourceTone(
  source: HrBudgetRevenueSource,
): 'success' | 'warn' | 'info' {
  switch (source) {
    case 'finance_ledger':
      return 'success';
    case 'manual_target':
      return 'warn';
    case 'unavailable':
      return 'info';
  }
}

export function budgetRevenueSourceMessageKey(
  source: HrBudgetRevenueSource,
  financeAppEnabled = false,
): MessageKey {
  switch (source) {
    case 'finance_ledger':
      return 'hr.ops.budget.revenue.source.finance_ledger';
    case 'manual_target':
      return financeAppEnabled
        ? 'hr.ops.budget.revenue.source.manual_target'
        : 'hr.ops.budget.revenue.source.manual_target_finance_off';
    case 'unavailable':
      return 'hr.ops.budget.revenue.source.unavailable';
  }
}

export function budgetCliffReasonMessageKey(reason: HrBudgetCliffReason): MessageKey {
  switch (reason) {
    case 'tet_payout':
      return 'hr.ops.budget.cliff.reason.tet_payout';
    case 'committed_offers':
      return 'hr.ops.budget.cliff.reason.committed_offers';
    case 'scheduled_raises':
      return 'hr.ops.budget.cliff.reason.scheduled_raises';
    case 'planned_hires':
      return 'hr.ops.budget.cliff.reason.planned_hires';
  }
}

export function budgetCheckCodeMessageKey(code: HrBudgetCheckCode): MessageKey {
  switch (code) {
    case 'budget_overrun':
      return 'hr.ops.budget.ly.check.budget_overrun';
    case 'payroll_revenue_ratio_spike':
      return 'hr.ops.budget.ly.check.payroll_revenue_ratio_spike';
    case 'cash_cliff_60d':
      return 'hr.ops.budget.ly.check.cash_cliff_60d';
  }
}

export function budgetCheckTone(check: Pick<HrBudgetDeterministicCheck, 'severity' | 'count'>): 'warn' | 'info' {
  if (check.severity === 'warn' || check.count > 0) return 'warn';
  return 'info';
}

export function budgetBriefAiReasonTone(reason: HrBudgetBriefAiReason): 'info' | 'warn' {
  if (reason === 'ok' || reason === 'off') return 'info';
  return 'warn';
}

export function budgetBriefAiReasonMessageKey(reason: HrBudgetBriefAiReason): MessageKey {
  switch (reason) {
    case 'ok':
      return 'hr.ops.budget.brief.aiStates.ok';
    case 'off':
      return 'hr.ops.budget.brief.aiStates.off';
    case 'budget':
      return 'hr.ops.budget.brief.aiStates.budget';
    case 'rate_limited':
      return 'hr.ops.budget.brief.aiStates.rate_limited';
    case 'refused':
      return 'hr.ops.budget.brief.aiStates.refused';
    case 'unavailable':
      return 'hr.ops.budget.brief.aiStates.unavailable';
  }
}

/**
 * Ensures all 3 Ly deterministic llmCost: 0 checks (budget_overrun, payroll_revenue_ratio_spike,
 * cash_cliff_60d) are always surfaced in canonical order with 100% AI-off parity.
 */
export function resolveDeterministicBudgetChecks(
  forecast: HrBudgetForecastResult,
): HrBudgetDeterministicCheck[] {
  const byCode = new Map<HrBudgetCheckCode, HrBudgetDeterministicCheck>();
  for (const check of forecast.checks) {
    byCode.set(check.code, {
      ...check,
      llmCost: 0,
    });
  }

  const ratioSpikeMicro = parseSignedDecimalMicroUnits(forecast.revenueBridge.ratioSpikePp);
  const ratioSpikeTriggered =
    forecast.revenueBridge.exceedsTargetRatio ||
    (ratioSpikeMicro !== null && ratioSpikeMicro >= 5_000_000n);

  const overOrNearScopes =
    [
      forecast.currentMonthVariance,
      ...getVisibleDepartmentSplits(forecast),
      ...getVisibleBranchSplits(forecast),
    ].filter((s) => s.status === 'over_budget' || s.status === 'near_cap').length;

  const fallbackByCode: Record<HrBudgetCheckCode, HrBudgetDeterministicCheck> = {
    budget_overrun: {
      code: 'budget_overrun',
      severity: overOrNearScopes > 0 ? 'warn' : 'info',
      count: overOrNearScopes,
      llmCost: 0,
      summaryVi:
        overOrNearScopes > 0
          ? `Có ${overOrNearScopes} phạm vi quỹ lương đạt từ 90% trở lên hoặc vượt hạn mức ngân sách tháng.`
          : 'Quỹ lương thực tế và cam kết đang nằm trong hạn mức ngân sách đã cấu hình.',
      summaryEn:
        overOrNearScopes > 0
          ? `${overOrNearScopes} payroll budget scope(s) reached at least 90% or exceeded the monthly cap.`
          : 'Actual and committed payroll is currently within the configured budget cap.',
    },
    payroll_revenue_ratio_spike: {
      code: 'payroll_revenue_ratio_spike',
      severity: ratioSpikeTriggered ? 'warn' : 'info',
      count: ratioSpikeTriggered ? 1 : 0,
      llmCost: 0,
      summaryVi: ratioSpikeTriggered
        ? 'Tỷ lệ quỹ lương trên doanh thu đang vượt mục tiêu hoặc tăng đột biến so với bình quân 3 tháng.'
        : 'Tỷ lệ quỹ lương trên doanh thu ổn định trong ngưỡng mục tiêu.',
      summaryEn: ratioSpikeTriggered
        ? 'Payroll % of Revenue exceeds the target ratio or spiked compared to the 3-month baseline.'
        : 'Payroll % of Revenue is within target and stable versus the 3-month baseline.',
    },
    cash_cliff_60d: {
      code: 'cash_cliff_60d',
      severity: forecast.cashCliffs60d.length > 0 ? 'warn' : 'info',
      count: forecast.cashCliffs60d.length,
      llmCost: 0,
      summaryVi:
        forecast.cashCliffs60d.length > 0
          ? `Phát hiện ${forecast.cashCliffs60d.length} tháng có đỉnh chi tiền mặt trong 60 ngày tới.`
          : 'Không có đỉnh chi tiền mặt đột biến trong 60 ngày tới.',
      summaryEn:
        forecast.cashCliffs60d.length > 0
          ? `Detected ${forecast.cashCliffs60d.length} upcoming cash-outflow cliff month(s) within 60 days.`
          : 'No upcoming 60-day cash-outflow cliff detected.',
    },
  };

  return HR_BUDGET_CHECK_CODES.map((code) => byCode.get(code) ?? fallbackByCode[code]);
}

/**
 * 100% deterministic AI-off fallback brief built strictly from formatted decimal strings and counts.
 */
export function buildDeterministicBudgetBrief(
  forecast: HrBudgetForecastResult,
  locale: Locale,
  reason: Exclude<HrBudgetBriefAiReason, 'ok'> = 'off',
  orgBaseCurrency?: string | null,
): HrBudgetBriefResult {
  const vi = locale === 'vi';
  const currency = resolveHrCurrency(forecast.currency, orgBaseCurrency);
  const cur = forecast.currentMonthVariance;
  const checks = resolveDeterministicBudgetChecks(forecast);
  const committed = formatBudgetVnd(cur.actualPlusCommittedVnd, locale, currency);
  const peakAmount = formatBudgetVnd(forecast.totals.peakCashOutflowVnd, locale, currency);
  const totalOutflow = formatBudgetVnd(forecast.totals.totalCashOutflowVnd, locale, currency);

  const summary = vi
    ? `Dự báo quỹ lương ${forecast.horizonMonths} tháng từ ${forecast.startMonth}: thực chi và cam kết tháng hiện tại là ${committed}, tổng dòng tiền dự kiến ${totalOutflow}, cao điểm vào ${forecast.totals.peakMonth} (${peakAmount}).`
    : `${forecast.horizonMonths}-month payroll forecast from ${forecast.startMonth}: current month actual plus committed burn is ${committed}, total projected cash outflow is ${totalOutflow}, peaking in ${forecast.totals.peakMonth} (${peakAmount}).`;

  const highlights: string[] = [];
  if (cur.budgetCapVnd !== null) {
    const cap = formatBudgetVnd(cur.budgetCapVnd, locale, currency);
    const util = cur.utilizationCommittedPct
      ? formatBudgetDecimal(cur.utilizationCommittedPct, locale)
      : '0';
    highlights.push(
      vi
        ? `Hạn mức tháng ${cur.month}: ${cap} (đã dùng ${util}% gồm lương thực tế và offer cam kết).`
        : `Monthly cap for ${cur.month}: ${cap} (${util}% utilized including committed offers).`,
    );
  }
  if (forecast.revenueBridge.payrollPctOfRevenue !== null) {
    const pct = formatBudgetDecimal(forecast.revenueBridge.payrollPctOfRevenue, locale);
    const sourceLabel =
      forecast.revenueBridge.revenueSource === 'manual_target'
        ? vi
          ? 'doanh thu mục tiêu thủ công'
          : 'manual target revenue'
        : vi
          ? 'sổ Tài chính'
          : 'Finance ledger';
    highlights.push(
      vi
        ? `Tỷ lệ quỹ lương / doanh thu: ${pct}% (nguồn: ${sourceLabel}).`
        : `Payroll % of Revenue: ${pct}% (source: ${sourceLabel}).`,
    );
  }
  if (forecast.cashCliffs60d.length > 0) {
    const first = forecast.cashCliffs60d[0]!;
    highlights.push(
      vi
        ? `Cảnh báo đỉnh chi 60 ngày vào ${first.month}: dự chi ${formatBudgetVnd(first.projectedOutflowVnd, locale, currency)} (tăng ${formatBudgetVnd(first.spikeVnd, locale, currency)}).`
        : `60-day cash cliff in ${first.month}: projected ${formatBudgetVnd(first.projectedOutflowVnd, locale, currency)} (+${formatBudgetVnd(first.spikeVnd, locale, currency)}).`,
    );
  }

  const nextActions: string[] = [
    vi
      ? 'Chủ doanh nghiệp kiểm tra các cảnh báo vượt hạn mức và đỉnh tiền mặt trước khi duyệt tuyển mới hoặc chốt kỳ lương.'
      : 'Owner reviews overrun and cash-cliff alerts before approving new hires or closing payroll.',
  ];
  if (forecast.revenueBridge.revenueSource === 'manual_target') {
    nextActions.push(
      vi
        ? 'Cập nhật doanh thu mục tiêu thủ công hoặc bật ứng dụng Tài chính để theo dõi tỷ lệ lương trên doanh thu theo sổ kế toán.'
        : 'Keep manual target revenue updated or enable Finance to track ledger-backed Payroll % of Revenue.',
    );
  }

  return {
    legalEntityId: forecast.legalEntityId,
    startMonth: forecast.startMonth,
    horizonMonths: forecast.horizonMonths,
    revenueSource: forecast.revenueBridge.revenueSource,
    checks,
    summary,
    highlights,
    nextActions,
    ai: {
      ok: false,
      reason,
    },
    tainted: true,
    humanApprovalRequired: true,
  };
}

export type HeadcountSlotStatus = 'available' | 'full' | 'exceeded';

export function resolveHeadcountSlotStatus(
  slot: Pick<HrHeadcountSlotView, 'remainingSlots'>,
): HeadcountSlotStatus {
  if (slot.remainingSlots < 0) return 'exceeded';
  if (slot.remainingSlots === 0) return 'full';
  return 'available';
}

export function headcountSlotStatusTone(
  status: HeadcountSlotStatus,
): 'success' | 'warn' | 'danger' {
  switch (status) {
    case 'exceeded':
      return 'danger';
    case 'full':
      return 'warn';
    case 'available':
      return 'success';
  }
}

/**
 * Filters manager headcount slots by selected department while retaining branch (work_location)
 * slots when applicable, or returns all slots when no department filter is active.
 */
export function filterHeadcountSlotsByDepartment(
  slots: readonly HrHeadcountSlotView[],
  selectedDepartmentId: string,
): HrHeadcountSlotView[] {
  const deptId = selectedDepartmentId.trim();
  if (!deptId) return [...slots];
  return slots.filter(
    (slot) => slot.departmentId === deptId || slot.scopeType === 'work_location',
  );
}

export type HrHeadcountScopeType = HrHeadcountSlotView['scopeType'];

export interface HeadcountScopeTypeSummary {
  scopeType: HrHeadcountScopeType;
  scopeCount: number;
  totalApproved: number;
  totalActive: number;
  totalOpenings: number;
  totalRemaining: number;
  exceededCount: number;
  fullCount: number;
}

export interface HeadcountSlotsSummary {
  primaryScopeType: HrHeadcountScopeType | null;
  totalApproved: number;
  totalActive: number;
  totalOpenings: number;
  totalRemaining: number;
  exceededCount: number;
  fullCount: number;
  byScopeType: HeadcountScopeTypeSummary[];
}

const HEADCOUNT_SCOPE_ORDER: readonly HrHeadcountScopeType[] = [
  'org',
  'department',
  'work_location',
];

export function headcountScopeTypeMessageKey(scopeType: HrHeadcountScopeType): MessageKey {
  switch (scopeType) {
    case 'org':
      return 'hr.team.headcountSlots.scopeType.org';
    case 'department':
      return 'hr.team.headcountSlots.scopeType.department';
    case 'work_location':
      return 'hr.team.headcountSlots.scopeType.work_location';
  }
}

/**
 * Summarizes headcount slots strictly by distinct scope (`scopeType:departmentId:workLocationId`)
 * and keeps scope types separated so:
 * - Multiple role lines in the same department/branch sum `approvedHeadcount` per line while
 *   counting scope-level `activeHeadcount`, `openJobOpeningCount`, and `remainingSlots` ONCE.
 * - Overlapping scope types (`org`, `department`, `work_location`) are never added together;
 *   top-level totals reflect the highest non-overlapping scope type (`org` > `department` > `work_location`),
 *   while `byScopeType` exposes each scope type independently.
 */
export function summarizeHeadcountSlots(
  slots: readonly HrHeadcountSlotView[],
): HeadcountSlotsSummary {
  const scopeBuckets = new Map<
    string,
    {
      scopeType: HrHeadcountScopeType;
      approved: number;
      active: number;
      openings: number;
      remaining: number;
    }
  >();

  for (const slot of slots) {
    const scopeKey = `${slot.scopeType}:${slot.departmentId ?? ''}:${slot.workLocationId ?? ''}`;
    const existing = scopeBuckets.get(scopeKey);
    if (existing) {
      existing.approved += slot.approvedHeadcount;
    } else {
      scopeBuckets.set(scopeKey, {
        scopeType: slot.scopeType,
        approved: slot.approvedHeadcount,
        active: slot.activeHeadcount,
        openings: slot.openJobOpeningCount,
        remaining: slot.remainingSlots,
      });
    }
  }

  const byScopeType: HeadcountScopeTypeSummary[] = [];
  let totalExceededScopes = 0;
  let totalFullScopes = 0;

  for (const scopeType of HEADCOUNT_SCOPE_ORDER) {
    let scopeCount = 0;
    let totalApproved = 0;
    let totalActive = 0;
    let totalOpenings = 0;
    let totalRemaining = 0;
    let exceededCount = 0;
    let fullCount = 0;

    for (const bucket of scopeBuckets.values()) {
      if (bucket.scopeType !== scopeType) continue;
      scopeCount += 1;
      totalApproved += bucket.approved;
      totalActive += bucket.active;
      totalOpenings += bucket.openings;
      totalRemaining += bucket.remaining;
      if (bucket.remaining < 0) {
        exceededCount += 1;
      } else if (bucket.remaining === 0) {
        fullCount += 1;
      }
    }

    if (scopeCount > 0) {
      totalExceededScopes += exceededCount;
      totalFullScopes += fullCount;
      byScopeType.push({
        scopeType,
        scopeCount,
        totalApproved,
        totalActive,
        totalOpenings,
        totalRemaining,
        exceededCount,
        fullCount,
      });
    }
  }

  const primary = byScopeType[0] ?? null;

  return {
    primaryScopeType: primary ? primary.scopeType : null,
    totalApproved: primary ? primary.totalApproved : 0,
    totalActive: primary ? primary.totalActive : 0,
    totalOpenings: primary ? primary.totalOpenings : 0,
    totalRemaining: primary ? primary.totalRemaining : 0,
    exceededCount: totalExceededScopes,
    fullCount: totalFullScopes,
    byScopeType,
  };
}
