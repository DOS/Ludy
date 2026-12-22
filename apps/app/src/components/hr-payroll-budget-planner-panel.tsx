// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 39D S39D-3 (#11137, docs/plan/payroll.md section 41):
// Payroll Budget Planner & 3/6/12-Month Cash-Outflow Panel inside /hr/payroll (strictly owner/admin only).
// Includes 1-click baseline seeding (locked payroll run or target Payroll % of Revenue cap, OPC-friendly),
// Budget vs Actual vs Committed variance (auto-hiding department & branch splits when unconfigured),
// live Payroll % of Revenue with Finance-ledger vs manual-target badge, 3/6/12M cash-outflow timeline,
// instant "+1 Hire" simulator drawer, formula-safe 3-sheet XLSX export, Ly 3 deterministic llmCost:0 badges,
// task-framed Ly brief with tainted:true advisory badge & AI-off deterministic fallback (#1210 Vy-only compliant),
// and a non-blocking advisory banner for the /hr/payroll run review/close sheet.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  CURRENCY_MINOR_UNITS,
  vietnamToday,
  type HrBudgetAdvisoryCheckResult,
  type HrBudgetAiStatusResult,
  type HrBudgetBriefResult,
  type HrBudgetForecastResult,
  type HrBudgetHorizonMonths,
  type HrBudgetPlanListResult,
  type HrBudgetPlanSeedBaseline,
  type HrBudgetPlanSeedBaselineResult,
  type HrBudgetPlanUpsert,
  type HrBudgetPlanView,
  type HrBudgetRevenueSourceValue,
  type HrBudgetScopeVariance,
  type HrBudgetSimulateHireResult,
  type HrBudgetVarianceStatusValue,
  type HrHeadcountLineListResult,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import {
  HrHireSimulatorDrawer,
  formatSignedVnd,
  normalizeBudgetMoneyInput,
} from './hr-hire-simulator-drawer.tsx';
import { DataTable, Empty, ErrorText, LoadError, MoneyText, Notice, TableSkeleton } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const REFRESH_ON_MOUNT = {
  staleTime: 0,
  refetchOnMount: 'always',
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
} as const;
const NUM = 'text-right font-sans tabular-nums whitespace-nowrap';
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const PCT_RE = /^(?:100(?:\.0{1,2})?|\d{1,2}(?:\.\d{1,2})?)$/;
const NON_NEGATIVE_MONEY_RE = /^\d{1,16}(\.\d{1,2})?$/;
const PHONE_INPUT = 'max-md:min-h-11';
const PHONE_SELECT = 'max-md:min-h-11 [&_select]:max-md:min-h-11';
const HORIZON_OPTIONS: readonly HrBudgetHorizonMonths[] = [3, 6, 12];

function isForbiddenQueryError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { status?: unknown; code?: unknown; data?: { code?: unknown } };
  return err.status === 403 || err.code === 'FORBIDDEN' || err.data?.code === 'FORBIDDEN';
}

function downloadBase64Xlsx(filename: string, mimeType: string, base64: string): void {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function normalizeBudgetPctInput(raw: string): string {
  const compact = raw.trim().replace(/\s+/g, '');
  if (!compact || !/^[\d.,]+$/.test(compact)) return '';
  if (compact.includes('.') && compact.includes(',')) return '';
  const canonical = compact.replace(',', '.');
  return PCT_RE.test(canonical) ? canonical : '';
}

export function varianceBadgeVariant(
  status: HrBudgetVarianceStatusValue,
): 'success' | 'warning' | 'destructive' | 'secondary' {
  if (status === 'over_budget') return 'destructive';
  if (status === 'near_cap') return 'warning';
  if (status === 'within_budget') return 'success';
  return 'secondary';
}

export function revenueSourceBadgeVariant(
  source: HrBudgetRevenueSourceValue,
): 'brand' | 'secondary' | 'outline' {
  if (source === 'finance_ledger') return 'brand';
  if (source === 'manual_target') return 'secondary';
  return 'outline';
}

export function budgetCurrencyMinorUnits(currency?: string | null): number {
  if (!currency) return 0;
  const code = currency.trim().toUpperCase();
  return CURRENCY_MINOR_UNITS[code] ?? 0;
}

function normalizeMinorUnits(minorUnits?: number, currency?: string | null): number {
  if (minorUnits !== undefined) {
    return Number.isInteger(minorUnits) && minorUnits >= 0 ? minorUnits : 0;
  }
  return budgetCurrencyMinorUnits(currency);
}

/**
 * Builds an annual org-level `hr.budget.plan.upsert` payload (`periodMonth: null`) from monthly user inputs.
 * The server divides annual rows (`period_month IS NULL`) by 12 (`resolveScopePlanForMonth`), so both monthly cap
 * and monthly target revenue are multiplied by 12 via `decimal.js` before saving.
 * - Preserves org currency minor units (`minorUnits` or `CURRENCY_MINOR_UNITS[currency]`, default `0` for VND)
 *   using `Decimal.ROUND_HALF_UP` before multiplying by 12.
 * - Tracks which fields were edited: if the user edits target revenue or % without editing the prefilled cap,
 *   the new cap is derived from `targetRevenue * targetPct / 100`.
 * - Explicitly clearing a previously saved target sends `null` instead of silently restoring the old value.
 * - Preserves untouched saved targets, `employerBurdenIncluded`, and `note` from `existingPlan`.
 */
export function buildAnnualOrgBudgetUpsertInput(params: {
  legalEntityId?: string | undefined;
  fiscalYear: number;
  currency?: string | undefined;
  minorUnits?: number | undefined;
  manualMonthlyCapVnd?: string | undefined;
  targetMonthlyRevenueVnd?: string | undefined;
  targetPayrollPctOfRevenue?: string | undefined;
  manualCapEdited?: boolean | undefined;
  targetRevEdited?: boolean | undefined;
  targetPctEdited?: boolean | undefined;
  existingPlan?:
    | Pick<
        HrBudgetPlanView,
        | 'payrollCapVnd'
        | 'targetRevenueVnd'
        | 'targetPayrollPctOfRevenue'
        | 'employerBurdenIncluded'
        | 'note'
      >
    | null
    | undefined;
}): {
  payload: HrBudgetPlanUpsert;
  monthlyCapVnd: string;
  sourceKind: 'manual_cap' | 'target_revenue_pct';
} {
  const dp = normalizeMinorUnits(params.minorUnits, params.currency);
  const roundDp = (val: ReturnType<typeof money>) => val.toDecimalPlaces(dp, Decimal.ROUND_HALF_UP);
  const fmtDp = (val: ReturnType<typeof money>) => roundDp(val).toFixed(dp);

  const manualCap = params.manualMonthlyCapVnd?.trim() || '';
  const targetRev = params.targetMonthlyRevenueVnd?.trim() || '';
  const targetPct = params.targetPayrollPctOfRevenue?.trim() || '';
  const existing = params.existingPlan ?? null;
  const manualCapEdited = params.manualCapEdited ?? Boolean(manualCap);
  const targetRevEdited = params.targetRevEdited ?? Boolean(targetRev);
  const targetPctEdited = params.targetPctEdited ?? Boolean(targetPct);

  const existingMonthlyRev = existing?.targetRevenueVnd
    ? fmtDp(money(existing.targetRevenueVnd).div(12))
    : '';
  const effectiveMonthlyRev = targetRevEdited ? targetRev : targetRev || existingMonthlyRev;
  const effectiveTargetPct = targetPctEdited
    ? targetPct
    : targetPct || existing?.targetPayrollPctOfRevenue || '';

  const hasFullRatio = effectiveMonthlyRev !== '' && effectiveTargetPct !== '';
  const deriveFromRatio =
    (targetRevEdited || targetPctEdited || (manualCapEdited && manualCap === '')) &&
    (!manualCapEdited || manualCap === '') &&
    hasFullRatio;

  let sourceKind: 'manual_cap' | 'target_revenue_pct';
  let monthlyCapDecimal: ReturnType<typeof money>;
  let annualCapVnd: string;

  if (manualCapEdited && manualCap !== '') {
    sourceKind = 'manual_cap';
    monthlyCapDecimal = roundDp(money(manualCap));
    annualCapVnd = monthlyCapDecimal.times(12).toFixed(dp);
  } else if (deriveFromRatio) {
    sourceKind = 'target_revenue_pct';
    monthlyCapDecimal = roundDp(
      money(effectiveMonthlyRev).times(money(effectiveTargetPct)).div(100),
    );
    annualCapVnd = monthlyCapDecimal.times(12).toFixed(dp);
  } else if (existing?.payrollCapVnd) {
    // Preserve the exact stored annual cap when neither manual cap nor a complete ratio was edited.
    sourceKind = 'manual_cap';
    annualCapVnd = existing.payrollCapVnd;
    monthlyCapDecimal = roundDp(money(existing.payrollCapVnd).div(12));
  } else if (manualCap !== '') {
    sourceKind = 'manual_cap';
    monthlyCapDecimal = roundDp(money(manualCap));
    annualCapVnd = monthlyCapDecimal.times(12).toFixed(dp);
  } else if (hasFullRatio) {
    sourceKind = 'target_revenue_pct';
    monthlyCapDecimal = roundDp(
      money(effectiveMonthlyRev).times(money(effectiveTargetPct)).div(100),
    );
    annualCapVnd = monthlyCapDecimal.times(12).toFixed(dp);
  } else {
    sourceKind = 'manual_cap';
    monthlyCapDecimal = money(0);
    annualCapVnd = fmtDp(monthlyCapDecimal);
  }

  let resolvedTargetRev: string | null | undefined;
  if (targetRevEdited) {
    resolvedTargetRev = targetRev ? roundDp(money(targetRev)).times(12).toFixed(dp) : null;
  } else if (existing?.targetRevenueVnd !== undefined && existing.targetRevenueVnd !== null) {
    resolvedTargetRev = existing.targetRevenueVnd;
  }

  let resolvedTargetPct: string | null | undefined;
  if (targetPctEdited) {
    resolvedTargetPct = targetPct || null;
  } else if (
    existing?.targetPayrollPctOfRevenue !== undefined &&
    existing.targetPayrollPctOfRevenue !== null
  ) {
    resolvedTargetPct = existing.targetPayrollPctOfRevenue;
  }

  const employerBurdenIncluded = existing?.employerBurdenIncluded ?? true;
  const note = existing?.note ?? undefined;

  return {
    payload: {
      ...(params.legalEntityId ? { legalEntityId: params.legalEntityId } : {}),
      fiscalYear: params.fiscalYear,
      periodMonth: null,
      scopeType: 'org',
      payrollCapVnd: annualCapVnd,
      ...(resolvedTargetRev !== undefined ? { targetRevenueVnd: resolvedTargetRev } : {}),
      ...(resolvedTargetPct !== undefined ? { targetPayrollPctOfRevenue: resolvedTargetPct } : {}),
      employerBurdenIncluded,
      ...(note !== undefined ? { note } : {}),
    },
    monthlyCapVnd: monthlyCapDecimal.toFixed(dp),
    sourceKind,
  };
}

/**
 * Extracts the kept monthly cap from a skipped `seedBaseline` result (`plans[0]`).
 * When `seedBaseline` skips an existing annual plan, `baselineMonthlyCapVnd` carries the newly computed
 * proposed baseline while `plans[0].payrollCapVnd` holds the kept annual (or monthly) cap.
 */
export function keptMonthlyCapFromSeedResult(
  res: Pick<HrBudgetPlanSeedBaselineResult, 'plans' | 'baselineMonthlyCapVnd'> & {
    currency?: string | undefined;
  },
  minorUnits?: number,
): string {
  const dp = normalizeMinorUnits(minorUnits, res.currency);
  const existing = res.plans[0];
  if (!existing) return res.baselineMonthlyCapVnd;
  if (existing.periodMonth === null) {
    return money(existing.payrollCapVnd).div(12).toDecimalPlaces(dp, Decimal.ROUND_HALF_UP).toFixed(dp);
  }
  return money(existing.payrollCapVnd).toDecimalPlaces(dp, Decimal.ROUND_HALF_UP).toFixed(dp);
}

/**
 * Builds the `hr.budget.plan.seedBaseline` payload.
 * Defaults to `overwriteExisting: false` so an accidental click never wipes an existing plan;
 * on explicit overwrite confirmation, forwards existing revenue targets (converted to monthly),
 * `employerBurdenIncluded`, and `note` so saved plan metadata is never wiped to NULL.
 */
export function buildSeedBaselineInput(params: {
  legalEntityId?: string | undefined;
  fiscalYear: number;
  currency?: string | undefined;
  minorUnits?: number | undefined;
  overwriteExisting?: boolean | undefined;
  targetMonthlyRevenueVnd?: string | undefined;
  targetPayrollPctOfRevenue?: string | undefined;
  fallbackMonthlyCapVnd?: string | undefined;
  existingPlan?:
    | Pick<
        HrBudgetPlanView,
        'targetRevenueVnd' | 'targetPayrollPctOfRevenue' | 'employerBurdenIncluded' | 'note'
      >
    | null
    | undefined;
}): HrBudgetPlanSeedBaseline {
  const dp = normalizeMinorUnits(params.minorUnits, params.currency);
  const existing = params.existingPlan ?? null;
  const existingMonthlyRev = existing?.targetRevenueVnd
    ? money(existing.targetRevenueVnd).div(12).toDecimalPlaces(dp, Decimal.ROUND_HALF_UP).toFixed(dp)
    : undefined;
  const formMonthlyRev = params.targetMonthlyRevenueVnd?.trim() || undefined;
  const formTargetPct = params.targetPayrollPctOfRevenue?.trim() || undefined;
  const resolvedMonthlyRev = formMonthlyRev ?? existingMonthlyRev;
  const resolvedTargetPct = formTargetPct ?? existing?.targetPayrollPctOfRevenue ?? undefined;
  const fallbackCap = params.fallbackMonthlyCapVnd?.trim() || undefined;
  const employerBurdenIncluded = existing?.employerBurdenIncluded ?? true;
  const note = existing?.note ?? undefined;

  return {
    ...(params.legalEntityId ? { legalEntityId: params.legalEntityId } : {}),
    fiscalYear: params.fiscalYear,
    mode: 'annual_org',
    ...(resolvedMonthlyRev !== undefined ? { targetRevenueVnd: resolvedMonthlyRev } : {}),
    ...(resolvedTargetPct !== undefined ? { targetPayrollPctOfRevenue: resolvedTargetPct } : {}),
    ...(fallbackCap !== undefined ? { fallbackMonthlyCapVnd: fallbackCap } : {}),
    employerBurdenIncluded,
    ...(note !== undefined ? { note } : {}),
    overwriteExisting: params.overwriteExisting ?? false,
  };
}

/** Resolves visible split views, auto-hiding department and branch tabs when 0 records exist. */
export function visibleBudgetSplitViews(
  data: Pick<HrBudgetForecastResult, 'hasDepartments' | 'hasBranches' | 'departmentSplits' | 'branchSplits'> | null | undefined,
): ReadonlyArray<'org' | 'department' | 'branch'> {
  const views: Array<'org' | 'department' | 'branch'> = ['org'];
  if (data && data.hasDepartments && data.departmentSplits.length > 0) {
    views.push('department');
  }
  if (data && data.hasBranches && data.branchSplits.length > 0) {
    views.push('branch');
  }
  return views;
}

export interface HrPayrollRunBudgetAdvisoryBannerProps {
  isOwnerOrAdmin: boolean;
  runId: string;
  month: string;
  legalEntityId?: string | undefined;
  /** Optional override for SSR and unit testing. */
  dataOverride?: HrBudgetAdvisoryCheckResult | undefined;
}

/**
 * Non-blocking advisory budget check banner inside the /hr/payroll run review & close flow.
 * Strictly advisory (`advisoryOnly: true`, `blocked: false`): never prevents an owner from approving payroll.
 */
export function HrPayrollRunBudgetAdvisoryBanner({
  isOwnerOrAdmin,
  runId,
  month,
  legalEntityId,
  dataOverride,
}: HrPayrollRunBudgetAdvisoryBannerProps) {
  const t = useTranslations('hrPayroll.budgetPlanner.runAdvisory');
  const f = useFormat();

  const advisoryQ = useQuery({
    ...orpc.hr.budget.advisoryCheck.queryOptions({
      input: {
        targetKind: 'payroll_run',
        payrollRunId: runId,
        month,
        ...(legalEntityId ? { legalEntityId } : {}),
      },
    }),
    enabled: isOwnerOrAdmin && dataOverride === undefined && Boolean(runId) && MONTH_RE.test(month),
    retry: false,
    ...REFRESH_ON_MOUNT,
  });

  if (!isOwnerOrAdmin) return null;
  if (advisoryQ.error && isForbiddenQueryError(advisoryQ.error)) return null;

  const data = dataOverride ?? advisoryQ.data;
  if (!data || (!data.hasConfiguredBudget && data.reasons.length === 0)) {
    return null;
  }

  const toneClass =
    data.advisoryStatus === 'over_budget'
      ? 'border-destructive/40 bg-destructive/10'
      : data.advisoryStatus === 'near_cap'
        ? 'border-warning/40 bg-warning/10'
        : 'border-border bg-muted/25';

  const badgeVariant =
    data.advisoryStatus === 'over_budget'
      ? 'destructive'
      : data.advisoryStatus === 'near_cap'
        ? 'warning'
        : 'success';

  return (
    <Alert
      role="status"
      className={`mb-4 ${toneClass}`}
      data-testid="hr-payroll-run-budget-advisory"
      data-advisory-status={data.advisoryStatus}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <AlertTitle className="flex flex-wrap items-center gap-2 text-sm">
          <span>{t('title')}</span>
          <Badge variant={badgeVariant} data-testid="hr-payroll-run-budget-advisory-status">
            {t(`status.${data.advisoryStatus}`)}
          </Badge>
          <Badge variant="outline">{t('nonBlockingBadge')}</Badge>
        </AlertTitle>
      </div>
      <AlertDescription className="mt-2 space-y-1.5 text-xs text-foreground">
        <p className="tabular-nums">
          {data.budgetCapVnd !== null
            ? t('summaryWithCap', {
                projected: f.money(data.projectedTotalPayrollVnd, 'VND'),
                cap: f.money(data.budgetCapVnd, 'VND'),
                utilization: data.utilizationPct ?? '0',
              })
            : t('summaryWithoutCap', {
                projected: f.money(data.projectedTotalPayrollVnd, 'VND'),
              })}
        </p>
        {data.varianceVnd !== null && (
          <p className="tabular-nums text-muted-foreground">
            {t('varianceLine', { variance: formatSignedVnd(f.money, data.varianceVnd) })}
          </p>
        )}
        {data.reasons.length > 0 && (
          <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
            {data.reasons.map((reason) => (
              <li key={reason}>{t(`reasons.${reason}`)}</li>
            ))}
          </ul>
        )}
        <p className="text-muted-foreground">{t('humanDecisionHint')}</p>
      </AlertDescription>
    </Alert>
  );
}

export interface HrPayrollBudgetPlannerPanelProps {
  /** Strictly owner/admin only. Hides completely when false. */
  isOwnerOrAdmin: boolean;
  /** Optional initial month (YYYY-MM). */
  initialMonth?: string | undefined;
  /** Optional legal entity scope. */
  legalEntityId?: string | undefined;
  /** Optional DOM section id. */
  sectionId?: string | undefined;
  /** Optional overrides for SSR and unit testing. */
  forecastOverride?: HrBudgetForecastResult | undefined;
  plansOverride?: HrBudgetPlanListResult | undefined;
  headcountLinesOverride?: HrHeadcountLineListResult | undefined;
  briefOverride?: HrBudgetBriefResult | undefined;
  aiStatusOverride?: HrBudgetAiStatusResult | undefined;
  simulatorResultOverride?: HrBudgetSimulateHireResult | undefined;
  errorOverride?: unknown;
  entitiesOverride?: ReadonlyArray<{ id: string; name: string }> | undefined;
  initialSimulatorOpen?: boolean | undefined;
}

export function HrPayrollBudgetPlannerPanel({
  isOwnerOrAdmin,
  initialMonth,
  legalEntityId: legalEntityIdProp,
  sectionId = 'hr-payroll-budget-planner',
  forecastOverride,
  plansOverride,
  headcountLinesOverride,
  briefOverride,
  aiStatusOverride,
  simulatorResultOverride,
  errorOverride,
  entitiesOverride,
  initialSimulatorOpen = false,
}: HrPayrollBudgetPlannerPanelProps) {
  const t = useTranslations('hrPayroll.budgetPlanner');
  const f = useFormat();
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const uid = useId();

  const [startMonth, setStartMonth] = useState(
    () => forecastOverride?.startMonth ?? initialMonth ?? vietnamToday().slice(0, 7),
  );
  const [horizonMonths, setHorizonMonths] = useState<HrBudgetHorizonMonths>(
    () => forecastOverride?.horizonMonths ?? 6,
  );
  const [selectedEntityId, setSelectedEntityId] = useState(legalEntityIdProp ?? '');
  const [includeTetAccrual, setIncludeTetAccrual] = useState(true);
  const [includeUnionFee, setIncludeUnionFee] = useState(true);
  const [includePendingOffers, setIncludePendingOffers] = useState(true);
  const [includePlannedHeadcount, setIncludePlannedHeadcount] = useState(true);
  const [splitView, setSplitView] = useState<'org' | 'department' | 'branch'>('org');
  const [simulatorOpen, setSimulatorOpen] = useState(initialSimulatorOpen);

  // Zero-setup baseline / cap form state (works for 1-person OPC planning hire #1)
  const [showCapForm, setShowCapForm] = useState(false);
  const [targetRevenueInput, setTargetRevenueInput] = useState('');
  const [targetPctInput, setTargetPctInput] = useState('');
  const [manualCapInput, setManualCapInput] = useState('');
  const [manualCapEdited, setManualCapEdited] = useState(false);
  const [targetRevEdited, setTargetRevEdited] = useState(false);
  const [targetPctEdited, setTargetPctEdited] = useState(false);
  const [seedNotice, setSeedNotice] = useState<HrBudgetPlanSeedBaselineResult | null>(null);
  const [exportNotice, setExportNotice] = useState<{ filename: string; sheets: readonly string[] } | null>(null);
  const [briefResult, setBriefResult] = useState<HrBudgetBriefResult | null>(briefOverride ?? null);
  const briefSeqRef = useRef(0);

  // Quick headcount plan line form state
  const [showHeadcountForm, setShowHeadcountForm] = useState(false);
  const [hcRoleTitle, setHcRoleTitle] = useState('');
  const [hcApprovedCount, setHcApprovedCount] = useState('1');
  const [hcPlannedGross, setHcPlannedGross] = useState('');
  const [hcPlannedMonth, setHcPlannedMonth] = useState(startMonth);
  const [hcDeptId, setHcDeptId] = useState('');
  const [hcBranchId, setHcBranchId] = useState('');

  const activeLegalEntityId = legalEntityIdProp ?? selectedEntityId;
  const monthValid = MONTH_RE.test(startMonth);
  const fiscalYear = monthValid ? Number.parseInt(startMonth.slice(0, 4), 10) : Number.parseInt(vietnamToday().slice(0, 4), 10);
  const activeScopeRef = useRef({ entityId: activeLegalEntityId, fiscalYear });
  activeScopeRef.current = { entityId: activeLegalEntityId, fiscalYear };
  const capFormDirty = manualCapEdited || targetRevEdited || targetPctEdited;

  const resetCapEditedFlags = () => {
    setManualCapEdited(false);
    setTargetRevEdited(false);
    setTargetPctEdited(false);
  };

  // Keep entity-scoped selectors, notices, and cap form clean when legal entity or fiscal year changes.
  useEffect(() => {
    setHcDeptId('');
    setHcBranchId('');
    setSeedNotice(null);
    setExportNotice(null);
    resetCapEditedFlags();
  }, [activeLegalEntityId, fiscalYear]);

  // Invalidate any displayed or in-flight Ly brief whenever forecast inputs change.
  useEffect(() => {
    briefSeqRef.current += 1;
    if (briefOverride === undefined) {
      setBriefResult(null);
    }
  }, [
    activeLegalEntityId,
    startMonth,
    horizonMonths,
    includeTetAccrual,
    includeUnionFee,
    includePendingOffers,
    includePlannedHeadcount,
    briefOverride,
  ]);

  // Keep headcount planned start month aligned to the active fiscal year when startMonth changes years.
  useEffect(() => {
    if (!monthValid) return;
    setHcPlannedMonth((cur) => (cur.startsWith(`${fiscalYear}-`) ? cur : startMonth));
  }, [fiscalYear, monthValid, startMonth]);

  const queryEnabled =
    isOwnerOrAdmin &&
    forecastOverride === undefined &&
    errorOverride === undefined &&
    monthValid;

  const entitiesQ = useQuery({
    ...orpc.legalEntities.list.queryOptions(),
    enabled:
      isOwnerOrAdmin &&
      legalEntityIdProp === undefined &&
      forecastOverride === undefined &&
      entitiesOverride === undefined,
    ...ONCE,
  });

  const forecastQ = useQuery({
    ...orpc.hr.budget.forecast.get.queryOptions({
      input: {
        ...(activeLegalEntityId ? { legalEntityId: activeLegalEntityId } : {}),
        startMonth,
        horizonMonths,
        includeTetAccrual,
        includeUnionFee,
        includePendingOffers,
        includePlannedHeadcount,
      },
    }),
    enabled: queryEnabled,
    retry: false,
    ...REFRESH_ON_MOUNT,
  });

  const plansQ = useQuery({
    ...orpc.hr.budget.plan.list.queryOptions({
      input: {
        ...(activeLegalEntityId ? { legalEntityId: activeLegalEntityId } : {}),
        fiscalYear,
        scopeType: 'org',
      },
    }),
    enabled:
      isOwnerOrAdmin &&
      plansOverride === undefined &&
      forecastOverride === undefined &&
      errorOverride === undefined,
    retry: false,
    ...REFRESH_ON_MOUNT,
  });

  const headcountLinesQ = useQuery({
    ...orpc.hr.budget.headcount.list.queryOptions({
      input: {
        ...(activeLegalEntityId ? { legalEntityId: activeLegalEntityId } : {}),
        fiscalYear,
      },
    }),
    enabled: isOwnerOrAdmin && headcountLinesOverride === undefined && forecastOverride === undefined && errorOverride === undefined,
    retry: false,
    ...REFRESH_ON_MOUNT,
  });

  const aiStatusQ = useQuery({
    ...orpc.hr.budget.aiStatus.queryOptions({ input: {} }),
    enabled: isOwnerOrAdmin && aiStatusOverride === undefined && forecastOverride === undefined && errorOverride === undefined,
    retry: false,
    ...ONCE,
  });

  const orgQ = useQuery({
    ...orpc.org.get.queryOptions(),
    enabled:
      isOwnerOrAdmin &&
      forecastOverride === undefined &&
      plansOverride === undefined &&
      errorOverride === undefined,
    retry: false,
    ...ONCE,
  });

  const data = forecastOverride ?? forecastQ.data;
  const plansData = plansOverride ?? plansQ.data;
  const budgetCurrency = (
    data?.currency ??
    plansData?.currency ??
    orgQ.data?.baseCurrency ??
    'VND'
  )
    .trim()
    .toUpperCase();
  const currencyMinorUnits = budgetCurrencyMinorUnits(budgetCurrency);
  // Budget plan API (`zHrBudgetNonNegativeMoney` / `NUMERIC(18, 2)`) accepts up to 2 decimal places.
  const formMinorUnits = Math.min(currencyMinorUnits, 2);
  const plansReady =
    plansOverride !== undefined ||
    forecastOverride !== undefined ||
    (plansQ.isSuccess && !plansQ.isFetching);
  const existingAnnualOrgPlan =
    (plansData?.plans ?? []).find(
      (p) => p.scopeType === 'org' && p.periodMonth === null && p.status === 'active',
    ) ?? null;
  const headcountData = headcountLinesOverride ?? headcountLinesQ.data;
  const aiStatus = aiStatusOverride ?? aiStatusQ.data;
  const queryError = errorOverride ?? forecastQ.error;

  // Prefill cap form from the active annual org plan when untouched so edits preserve saved fields.
  useEffect(() => {
    if (capFormDirty) return;
    if (existingAnnualOrgPlan) {
      setManualCapInput(
        money(existingAnnualOrgPlan.payrollCapVnd)
          .div(12)
          .toDecimalPlaces(formMinorUnits, Decimal.ROUND_HALF_UP)
          .toFixed(formMinorUnits),
      );
      setTargetRevenueInput(
        existingAnnualOrgPlan.targetRevenueVnd
          ? money(existingAnnualOrgPlan.targetRevenueVnd)
              .div(12)
              .toDecimalPlaces(formMinorUnits, Decimal.ROUND_HALF_UP)
              .toFixed(formMinorUnits)
          : '',
      );
      setTargetPctInput(existingAnnualOrgPlan.targetPayrollPctOfRevenue ?? '');
    } else {
      setManualCapInput('');
      setTargetRevenueInput('');
      setTargetPctInput('');
    }
  }, [existingAnnualOrgPlan, capFormDirty, formMinorUnits]);

  const refreshBudgetQueries = async () => {
    briefSeqRef.current += 1;
    if (briefOverride === undefined) {
      setBriefResult(null);
    }
    await queryClient.invalidateQueries({ queryKey: orpc.hr.budget.key() });
    await queryClient.invalidateQueries({ queryKey: orpc.hr.today.actionFeed.key() });
  };

  const seedFromPayrollMut = useMutation({
    onMutate: () => {
      setSeedNotice(null);
      return {
        startedOrg: getCurrentOrg(),
        startedEntityId: activeLegalEntityId,
        startedYear: fiscalYear,
      };
    },
    mutationFn: (opts?: { overwriteExisting?: boolean }) => {
      const normalizedManualCap = manualCapInput.trim()
        ? normalizeBudgetMoneyInput(manualCapInput, locale)
        : '';
      const normalizedRevenue = targetRevenueInput.trim()
        ? normalizeBudgetMoneyInput(targetRevenueInput, locale)
        : '';
      const normalizedPct = targetPctInput.trim()
        ? normalizeBudgetPctInput(targetPctInput)
        : '';
      return client.hr.budget.plan.seedBaseline(
        buildSeedBaselineInput({
          legalEntityId: activeLegalEntityId || undefined,
          fiscalYear,
          minorUnits: formMinorUnits,
          overwriteExisting: opts?.overwriteExisting ?? false,
          targetMonthlyRevenueVnd:
            normalizedRevenue && NON_NEGATIVE_MONEY_RE.test(normalizedRevenue)
              ? normalizedRevenue
              : undefined,
          targetPayrollPctOfRevenue: normalizedPct || undefined,
          fallbackMonthlyCapVnd:
            normalizedManualCap && NON_NEGATIVE_MONEY_RE.test(normalizedManualCap)
              ? normalizedManualCap
              : undefined,
          existingPlan: existingAnnualOrgPlan,
        }),
      );
    },
    onSuccess: async (res, _vars, ctx) => {
      if (
        ctx &&
        (ctx.startedOrg !== getCurrentOrg() ||
          ctx.startedEntityId !== activeScopeRef.current.entityId ||
          ctx.startedYear !== activeScopeRef.current.fiscalYear)
      ) {
        return;
      }
      setSeedNotice(res);
      if (res.createdCount + res.updatedCount > 0) {
        setShowCapForm(false);
        resetCapEditedFlags();
      }
      await refreshBudgetQueries();
    },
  });

  const saveCapMut = useMutation({
    onMutate: () => {
      setSeedNotice(null);
      return {
        startedOrg: getCurrentOrg(),
        startedEntityId: activeLegalEntityId,
        startedYear: fiscalYear,
      };
    },
    mutationFn: async () => {
      const cleanRevenue = targetRevenueInput.trim()
        ? normalizeBudgetMoneyInput(targetRevenueInput, locale)
        : '';
      const cleanPct = targetPctInput.trim() ? normalizeBudgetPctInput(targetPctInput) : '';
      const cleanManualCap = manualCapInput.trim()
        ? normalizeBudgetMoneyInput(manualCapInput, locale)
        : '';

      const { payload, monthlyCapVnd, sourceKind } = buildAnnualOrgBudgetUpsertInput({
        legalEntityId: activeLegalEntityId || undefined,
        fiscalYear,
        minorUnits: formMinorUnits,
        manualMonthlyCapVnd: cleanManualCap || undefined,
        targetMonthlyRevenueVnd: cleanRevenue || undefined,
        targetPayrollPctOfRevenue: cleanPct || undefined,
        manualCapEdited,
        targetRevEdited,
        targetPctEdited,
        existingPlan: existingAnnualOrgPlan,
      });

      const upsertRes = await client.hr.budget.plan.upsert(payload);
      return {
        legalEntityId: upsertRes.plan.legalEntityId,
        fiscalYear: upsertRes.plan.fiscalYear,
        sourceKind,
        sourcePayrollRunMonth: null,
        baselineMonthlyCapVnd: monthlyCapVnd,
        createdCount: 1,
        updatedCount: 0,
        skippedCount: 0,
        plans: [upsertRes.plan],
      };
    },
    onSuccess: async (res, _vars, ctx) => {
      if (
        ctx &&
        (ctx.startedOrg !== getCurrentOrg() ||
          ctx.startedEntityId !== activeScopeRef.current.entityId ||
          ctx.startedYear !== activeScopeRef.current.fiscalYear)
      ) {
        return;
      }
      setSeedNotice(res);
      setShowCapForm(false);
      resetCapEditedFlags();
      await refreshBudgetQueries();
    },
  });

  const saveHeadcountMut = useMutation({
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    mutationFn: () => {
      const cleanGross = hcPlannedGross.trim() ? normalizeBudgetMoneyInput(hcPlannedGross, locale) : '';
      const scopeType = hcDeptId ? 'department' : hcBranchId ? 'work_location' : 'org';
      return client.hr.budget.headcount.upsert({
        ...(activeLegalEntityId ? { legalEntityId: activeLegalEntityId } : {}),
        fiscalYear,
        scopeType,
        departmentId: scopeType === 'department' ? hcDeptId : null,
        workLocationId: scopeType === 'work_location' ? hcBranchId : null,
        roleTitle: hcRoleTitle.trim(),
        approvedHeadcount: Number(hcApprovedCount.trim()),
        ...(cleanGross ? { plannedMonthlyGrossVnd: cleanGross } : {}),
        ...(MONTH_RE.test(hcPlannedMonth) ? { plannedStartMonth: hcPlannedMonth } : {}),
      });
    },
    onSuccess: async (_res, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      setHcRoleTitle('');
      setHcApprovedCount('1');
      setHcPlannedGross('');
      setShowHeadcountForm(false);
      await refreshBudgetQueries();
    },
  });

  const archiveHeadcountMut = useMutation({
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    mutationFn: (id: string) => client.hr.budget.headcount.archive({ id }),
    onSuccess: async (_res, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      await refreshBudgetQueries();
    },
  });

  const exportXlsxMut = useMutation({
    onMutate: () => {
      setExportNotice(null);
      return { startedOrg: getCurrentOrg() };
    },
    mutationFn: () => {
      const targetEntity = activeLegalEntityId || data?.legalEntityId;
      return client.hr.budget.exportXlsx({
        ...(targetEntity ? { legalEntityId: targetEntity } : {}),
        startMonth: data?.startMonth ?? startMonth,
        horizonMonths,
        includeTetAccrual,
        includeUnionFee,
        includePendingOffers,
        includePlannedHeadcount,
        lang: locale,
      });
    },
    onSuccess: (res, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      downloadBase64Xlsx(res.filename, res.mimeType, res.base64);
      setExportNotice({ filename: res.filename, sheets: res.sheetNames });
    },
  });

  const briefMut = useMutation({
    onMutate: () => {
      const reqId = (briefSeqRef.current += 1);
      return { startedOrg: getCurrentOrg(), reqId };
    },
    mutationFn: () => {
      const targetEntity = activeLegalEntityId || data?.legalEntityId;
      return client.hr.budget.brief({
        ...(targetEntity ? { legalEntityId: targetEntity } : {}),
        startMonth: data?.startMonth ?? startMonth,
        horizonMonths,
        includeTetAccrual,
        lang: locale,
      });
    },
    onSuccess: (res, _vars, ctx) => {
      if (ctx && (ctx.startedOrg !== getCurrentOrg() || ctx.reqId !== briefSeqRef.current)) return;
      setBriefResult(res);
    },
  });

  if (!isOwnerOrAdmin) {
    return null;
  }

  const entities = entitiesOverride ?? (Array.isArray(entitiesQ.data) ? entitiesQ.data : []);
  const activeBrief =
    briefOverride ??
    (briefResult !== null &&
    data !== undefined &&
    briefResult.legalEntityId === data.legalEntityId &&
    briefResult.startMonth === data.startMonth &&
    briefResult.horizonMonths === data.horizonMonths
      ? briefResult
      : null);

  if (queryError && isForbiddenQueryError(queryError)) {
    return null;
  }

  const availableSplitViews = visibleBudgetSplitViews(data);
  const effectiveSplitView = availableSplitViews.includes(splitView) ? splitView : 'org';
  const splitRows: readonly HrBudgetScopeVariance[] =
    effectiveSplitView === 'department'
      ? (data?.departmentSplits ?? [])
      : effectiveSplitView === 'branch'
        ? (data?.branchSplits ?? [])
        : data
          ? [data.currentMonthVariance]
          : [];

  const departmentOptions = (data?.departmentSplits ?? [])
    .filter((row): row is HrBudgetScopeVariance & { scopeId: string } => row.scopeId !== null)
    .map((row) => ({ id: row.scopeId, name: row.scopeName }));

  const workLocationOptions = (data?.branchSplits ?? [])
    .filter((row): row is HrBudgetScopeVariance & { scopeId: string } => row.scopeId !== null)
    .map((row) => ({ id: row.scopeId, name: row.scopeName }));

  const hasRevenueInput = targetRevenueInput.trim() !== '';
  const hasPctInput = targetPctInput.trim() !== '';
  const hasManualCapInput = manualCapInput.trim() !== '';
  const cleanRevenue = hasRevenueInput ? normalizeBudgetMoneyInput(targetRevenueInput, locale) : '';
  const cleanPct = hasPctInput ? normalizeBudgetPctInput(targetPctInput) : '';
  const cleanManualCap = hasManualCapInput ? normalizeBudgetMoneyInput(manualCapInput, locale) : '';

  const revenueInputValid = !hasRevenueInput || (cleanRevenue !== '' && NON_NEGATIVE_MONEY_RE.test(cleanRevenue));
  const pctInputValid = !hasPctInput || cleanPct !== '';
  const manualCapInputValid = !hasManualCapInput || (cleanManualCap !== '' && NON_NEGATIVE_MONEY_RE.test(cleanManualCap));
  const hasValidCapSource =
    hasManualCapInput ||
    (hasRevenueInput && hasPctInput) ||
    (Boolean(existingAnnualOrgPlan) && !manualCapEdited);
  const canSaveCap =
    plansReady &&
    revenueInputValid &&
    pctInputValid &&
    manualCapInputValid &&
    hasValidCapSource;

  const derivedMonthlyCapPreview =
    (targetRevEdited || targetPctEdited || (manualCapEdited && !hasManualCapInput)) &&
    (!manualCapEdited || !hasManualCapInput) &&
    revenueInputValid &&
    pctInputValid &&
    cleanRevenue !== '' &&
    cleanPct !== ''
      ? money(cleanRevenue)
          .times(money(cleanPct))
          .div(100)
          .toDecimalPlaces(formMinorUnits, Decimal.ROUND_HALF_UP)
          .toFixed(formMinorUnits)
      : null;

  const trimmedHcCount = hcApprovedCount.trim();
  const parsedHcCount = /^\d+$/.test(trimmedHcCount) ? Number(trimmedHcCount) : Number.NaN;
  const hcGrossValid =
    hcPlannedGross.trim() === '' ||
    NON_NEGATIVE_MONEY_RE.test(normalizeBudgetMoneyInput(hcPlannedGross, locale));
  const canSaveHeadcount =
    hcRoleTitle.trim().length > 0 &&
    Number.isSafeInteger(parsedHcCount) &&
    parsedHcCount >= 0 &&
    parsedHcCount <= 10000 &&
    hcGrossValid;

  const needsInitialBudget = data?.currentMonthVariance.status === 'no_budget';
  const showOnboardingCard = needsInitialBudget || showCapForm;

  const handleSaveCapSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSaveCap || saveCapMut.isPending) return;
    saveCapMut.mutate();
  };

  const handleSaveHeadcountSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSaveHeadcount || saveHeadcountMut.isPending) return;
    saveHeadcountMut.mutate();
  };

  return (
    <section
      id={sectionId || undefined}
      tabIndex={-1}
      className="min-w-0 space-y-6 outline-none"
      aria-label={t('title')}
      data-testid="hr-payroll-budget-planner-panel"
    >
      <Card className="block min-w-0 space-y-4 p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
              <Badge variant="outline" data-testid="hr-budget-zero-ai-badge">
                {t('zeroAiBadge')}
              </Badge>
              {data && (
                <Badge
                  variant={revenueSourceBadgeVariant(data.revenueBridge.revenueSource)}
                  data-testid="hr-budget-revenue-source-badge"
                >
                  {t(`revenueSources.${data.revenueBridge.revenueSource}`)}
                </Badge>
              )}
            </div>
            <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={PHONE_TARGET}
              onClick={() => setShowCapForm((cur) => !cur)}
              aria-expanded={showOnboardingCard}
              data-testid="hr-budget-toggle-cap-form"
            >
              {t('configureBudgetBtn')}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={PHONE_TARGET}
              loading={exportXlsxMut.isPending}
              disabled={!monthValid || !data}
              onClick={() => exportXlsxMut.mutate()}
              data-testid="hr-budget-export-xlsx"
            >
              {t('exportXlsxBtn')}
            </Button>
            <Button
              type="button"
              size="sm"
              className={PHONE_TARGET}
              disabled={!monthValid}
              onClick={() => setSimulatorOpen(true)}
              data-testid="hr-budget-open-simulator"
            >
              {t('openSimulatorBtn')}
            </Button>
          </div>
        </div>

        {/* Filter & Forecast Controls */}
        <div className="flex flex-wrap items-end gap-3 border-t border-border pt-3">
          {entities.length > 1 && legalEntityIdProp === undefined && (
            <div className="space-y-1">
              <Label htmlFor={`${uid}-entity`} className="text-xs text-muted-foreground">
                {t('entityLabel')}
              </Label>
              <NativeSelect
                id={`${uid}-entity`}
                className={PHONE_SELECT}
                value={activeLegalEntityId || data?.legalEntityId || entities[0]?.id || ''}
                onChange={(e) => setSelectedEntityId(e.target.value)}
                data-testid="hr-budget-entity-select"
              >
                {entities.map((entity) => (
                  <NativeSelectOption key={entity.id} value={entity.id}>
                    {entity.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}

          <div className="space-y-1">
            <Label htmlFor={`${uid}-month`} className="text-xs text-muted-foreground">
              {t('startMonthLabel')}
            </Label>
            <Input
              id={`${uid}-month`}
              type="month"
              className={`w-40 ${PHONE_INPUT}`}
              value={startMonth}
              onChange={(e) => setStartMonth(e.target.value)}
              data-testid="hr-budget-start-month"
            />
          </div>

          <div className="space-y-1">
            <span className="block text-xs text-muted-foreground">{t('horizonLabel')}</span>
            <div className="flex flex-wrap gap-1" role="group" aria-label={t('horizonLabel')}>
              {HORIZON_OPTIONS.map((h) => (
                <Button
                  key={h}
                  type="button"
                  size="sm"
                  variant={horizonMonths === h ? 'default' : 'outline'}
                  className={PHONE_TARGET}
                  aria-pressed={horizonMonths === h}
                  onClick={() => setHorizonMonths(h)}
                  data-testid={`hr-budget-horizon-${h}`}
                >
                  {t('horizonOption', { months: String(h) })}
                </Button>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3 pt-1">
            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground">
              <Checkbox
                checked={includeTetAccrual}
                onCheckedChange={(checked) => setIncludeTetAccrual(Boolean(checked))}
                data-testid="hr-budget-toggle-tet"
              />
              <span>{t('toggleTetAccrual')}</span>
            </label>
            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground">
              <Checkbox
                checked={includeUnionFee}
                onCheckedChange={(checked) => setIncludeUnionFee(Boolean(checked))}
                data-testid="hr-budget-toggle-union"
              />
              <span>{t('toggleUnionFee')}</span>
            </label>
            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground">
              <Checkbox
                checked={includePendingOffers}
                onCheckedChange={(checked) => setIncludePendingOffers(Boolean(checked))}
                data-testid="hr-budget-toggle-offers"
              />
              <span>{t('toggleOffers')}</span>
            </label>
            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground">
              <Checkbox
                checked={includePlannedHeadcount}
                onCheckedChange={(checked) => setIncludePlannedHeadcount(Boolean(checked))}
                data-testid="hr-budget-toggle-planned"
              />
              <span>{t('togglePlannedHeadcount')}</span>
            </label>
          </div>
        </div>

        {exportXlsxMut.error && <ErrorText>{errorMessage(exportXlsxMut.error)}</ErrorText>}
        {exportNotice && (
          <Notice id="hr-budget-export-notice">
            {t('exportDone', {
              filename: exportNotice.filename,
              sheets: exportNotice.sheets.join(', '),
            })}
          </Notice>
        )}
        {seedNotice && (
          <Notice id="hr-budget-seed-notice">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>
                {seedNotice.createdCount + seedNotice.updatedCount > 0
                  ? t('seedDone', {
                      year: String(seedNotice.fiscalYear),
                      cap: f.money(seedNotice.baselineMonthlyCapVnd, 'VND'),
                      source: t(`baselineSources.${seedNotice.sourceKind}`),
                    })
                  : t('seedKeptExisting', {
                      year: String(seedNotice.fiscalYear),
                      keptCap: f.money(
                        keptMonthlyCapFromSeedResult(
                          seedNotice,
                          seedNotice.currency ? budgetCurrencyMinorUnits(seedNotice.currency) : currencyMinorUnits,
                        ),
                        'VND',
                      ),
                      proposedCap: f.money(seedNotice.baselineMonthlyCapVnd, 'VND'),
                      source: t(`baselineSources.${seedNotice.sourceKind}`),
                    })}
              </span>
              {seedNotice.createdCount + seedNotice.updatedCount === 0 && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  disabled={!plansReady}
                  loading={seedFromPayrollMut.isPending}
                  onClick={() => {
                    if (!plansReady) return;
                    seedFromPayrollMut.mutate({ overwriteExisting: true });
                  }}
                  data-testid="hr-budget-seed-confirm-overwrite"
                >
                  {t('onboarding.confirmOverwriteBtn')}
                </Button>
              )}
            </div>
          </Notice>
        )}

        {/* Zero-Setup 1-Click Onboarding & Target Payroll % of Revenue Cap */}
        {showOnboardingCard && (
          <div
            className="space-y-4 rounded-xl border border-border bg-muted/25 p-4"
            data-testid="hr-budget-onboarding-card"
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-sm font-semibold text-foreground">{t('onboarding.title')}</h3>
                  <Badge variant="outline" data-testid="hr-budget-onboarding-year">
                    {t('fiscalYearBadge', { year: String(fiscalYear) })}
                  </Badge>
                </div>
                <p className="text-xs text-muted-foreground">{t('onboarding.subtitle')}</p>
              </div>
              <Button
                type="button"
                size="sm"
                className={PHONE_TARGET}
                loading={seedFromPayrollMut.isPending}
                onClick={() => seedFromPayrollMut.mutate({ overwriteExisting: false })}
                data-testid="hr-budget-seed-last-run"
              >
                {t('onboarding.seedLastRunBtn')}
              </Button>
            </div>

            {plansQ.error && !isForbiddenQueryError(plansQ.error) && (
              <LoadError error={plansQ.error} refetch={plansQ.refetch} isFetching={plansQ.isFetching} />
            )}

            {seedFromPayrollMut.error && <ErrorText>{errorMessage(seedFromPayrollMut.error)}</ErrorText>}

            <form onSubmit={handleSaveCapSubmit} className="grid gap-3 border-t border-border pt-3 sm:grid-cols-3">
              <div className="space-y-1">
                <Label htmlFor={`${uid}-target-rev`} className="text-xs">
                  {t('onboarding.targetRevenueLabel')}
                </Label>
                <Input
                  id={`${uid}-target-rev`}
                  className={PHONE_INPUT}
                  inputMode="decimal"
                  value={targetRevenueInput}
                  onChange={(e) => {
                    setTargetRevEdited(true);
                    setTargetRevenueInput(e.target.value);
                  }}
                  placeholder={t('onboarding.targetRevenuePlaceholder')}
                  aria-invalid={!revenueInputValid}
                  data-testid="hr-budget-target-revenue"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor={`${uid}-target-pct`} className="text-xs">
                  {t('onboarding.targetPctLabel')}
                </Label>
                <Input
                  id={`${uid}-target-pct`}
                  className={PHONE_INPUT}
                  inputMode="decimal"
                  value={targetPctInput}
                  onChange={(e) => {
                    setTargetPctEdited(true);
                    setTargetPctInput(e.target.value);
                  }}
                  placeholder="25"
                  aria-invalid={!pctInputValid}
                  data-testid="hr-budget-target-pct"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor={`${uid}-manual-cap`} className="text-xs">
                  {t('onboarding.manualCapLabel')}
                </Label>
                <Input
                  id={`${uid}-manual-cap`}
                  className={PHONE_INPUT}
                  inputMode="decimal"
                  value={manualCapInput}
                  onChange={(e) => {
                    setManualCapEdited(true);
                    setManualCapInput(e.target.value);
                  }}
                  placeholder={t('onboarding.manualCapPlaceholder')}
                  aria-invalid={!manualCapInputValid}
                  data-testid="hr-budget-manual-cap"
                />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 sm:col-span-3">
                <div className="space-y-0.5">
                  <p className="text-xs text-muted-foreground">{t('onboarding.opcHint')}</p>
                  {derivedMonthlyCapPreview !== null && (
                    <p
                      className="text-xs font-medium text-foreground tabular-nums"
                      data-testid="hr-budget-derived-cap-preview"
                    >
                      {t('onboarding.derivedCapPreview', {
                        cap: f.money(derivedMonthlyCapPreview, 'VND'),
                        year: String(fiscalYear),
                      })}
                    </p>
                  )}
                </div>
                <Button
                  type="submit"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  disabled={!canSaveCap}
                  loading={saveCapMut.isPending}
                  data-testid="hr-budget-save-cap"
                >
                  {t('onboarding.saveCapBtn')}
                </Button>
              </div>
              {saveCapMut.error && (
                <div className="sm:col-span-3">
                  <ErrorText>{errorMessage(saveCapMut.error)}</ErrorText>
                </div>
              )}
            </form>
          </div>
        )}
      </Card>

      {!monthValid && <ErrorText>{t('invalidMonth')}</ErrorText>}

      {forecastQ.isLoading && forecastOverride === undefined && errorOverride === undefined && (
        <TableSkeleton columns={6} rows={4} />
      )}

      {queryError && (
        <LoadError error={queryError} refetch={forecastQ.refetch} isFetching={forecastQ.isFetching} />
      )}

      {data && (
        <>
          {/* KPI StatStrip */}
          <StatStrip columns={4} data-testid="hr-budget-stat-strip">
            <StatCard
              density="compact"
              label={t('kpis.monthlyCap')}
              value={
                data.currentMonthVariance.budgetCapVnd !== null ? (
                  <MoneyText>{f.money(data.currentMonthVariance.budgetCapVnd, 'VND')}</MoneyText>
                ) : (
                  t('kpis.notSet')
                )
              }
              hint={t(`varianceStatuses.${data.currentMonthVariance.status}`)}
            />
            <StatCard
              density="compact"
              label={t('kpis.actualPlusCommitted')}
              value={<MoneyText>{f.money(data.currentMonthVariance.actualPlusCommittedVnd, 'VND')}</MoneyText>}
              hint={
                data.currentMonthVariance.utilizationCommittedPct !== null
                  ? t('kpis.utilizationHint', { pct: data.currentMonthVariance.utilizationCommittedPct })
                  : t(`actualSources.${data.currentMonthVariance.actualSource}`)
              }
            />
            <StatCard
              density="compact"
              label={t('kpis.payrollPctRevenue')}
              value={
                data.revenueBridge.payrollPctOfRevenue !== null
                  ? `${data.revenueBridge.payrollPctOfRevenue}%`
                  : '-'
              }
              hint={t(`revenueSources.${data.revenueBridge.revenueSource}`)}
            />
            <StatCard
              density="compact"
              label={t('kpis.peakOutflow')}
              value={<MoneyText>{f.money(data.totals.peakCashOutflowVnd, 'VND')}</MoneyText>}
              hint={t('kpis.peakMonthHint', { month: data.totals.peakMonth })}
            />
          </StatStrip>

          {/* Ly 3 Deterministic Risk Badges (llmCost: 0) + Task-Framed Ly Brief */}
          <Card className="block min-w-0 space-y-4 p-4" data-testid="hr-budget-ly-section">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-sm font-semibold text-foreground">
                    {t('ly.title')}
                  </h3>
                  <Badge variant="outline" data-testid="hr-budget-ly-llm-zero">
                    {t('ly.deterministicBadge')}
                  </Badge>
                </div>
                <p className="text-xs text-muted-foreground">
                  {t('ly.subtitle')}
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                loading={briefMut.isPending}
                onClick={() => briefMut.mutate()}
                data-testid="hr-budget-ly-brief-btn"
              >
                {briefMut.isPending
                  ? t('ly.generatingBriefBtn')
                  : t('ly.generateBriefBtn')}
              </Button>
            </div>

            {aiStatus && (aiStatus.aiStopped || aiStatus.aiBudgetSpent) && (
              <p
                className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground"
                data-testid="hr-budget-ai-status-notice"
              >
                {aiStatus.aiStopped ? t('ly.aiStoppedHint') : t('ly.aiBudgetHint')}
              </p>
            )}

            <div className="grid gap-3 md:grid-cols-3" data-testid="hr-budget-ly-checks">
              {data.checks.map((check) => {
                const isWarn = check.severity === 'warn' && check.count > 0;
                return (
                  <div
                    key={check.code}
                    className={`space-y-1.5 rounded-lg border p-3 ${
                      isWarn ? 'border-warning/50 bg-warning/10' : 'border-border bg-card'
                    }`}
                    data-testid={`hr-budget-check-${check.code}`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <span className="text-xs font-semibold text-foreground">
                        {t(`ly.checks.${check.code}`)}
                      </span>
                      <div className="flex items-center gap-1">
                        <Badge variant={isWarn ? 'warning' : 'secondary'}>
                          {isWarn ? t('ly.checkCountWarn', { count: String(check.count) }) : t('ly.checkClear')}
                        </Badge>
                      </div>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {locale === 'en' ? check.summaryEn : check.summaryVi}
                    </p>
                  </div>
                );
              })}
            </div>

            {briefMut.error && <ErrorText>{errorMessage(briefMut.error)}</ErrorText>}

            {activeBrief && (
              <div
                className="space-y-2.5 rounded-lg border border-dashed border-proposal/60 bg-proposal/10 p-3.5 text-sm"
                data-testid="hr-budget-ly-brief-result"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-xs font-semibold text-foreground">
                      {t('ly.briefHeading')}
                    </span>
                    {activeBrief.tainted && (
                      <Badge variant="proposal" data-testid="hr-budget-ly-tainted-badge">
                        {t('ly.taintedBadge')}
                      </Badge>
                    )}
                  </div>
                  <Badge variant={activeBrief.ai.ok ? 'brand' : 'secondary'} data-testid="hr-budget-ly-ai-reason">
                    {t(`ly.aiReasons.${activeBrief.ai.reason}`)}
                  </Badge>
                </div>

                {(!includeUnionFee || !includePendingOffers || !includePlannedHeadcount) && (
                  <p className="text-xs text-muted-foreground" data-testid="hr-budget-ly-baseline-scope-note">
                    {t('ly.baselineScopeNote')}
                  </p>
                )}

                {!activeBrief.ai.ok && (
                  <p className="text-xs text-muted-foreground" data-testid="hr-budget-ly-fallback-note">
                    {t('ly.aiOffFallbackNote')}
                  </p>
                )}

                <p className="text-sm text-foreground">{activeBrief.summary}</p>

                {activeBrief.highlights.length > 0 && (
                  <div>
                    <p className="text-xs font-medium text-foreground">{t('ly.highlightsTitle')}</p>
                    <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs text-muted-foreground">
                      {activeBrief.highlights.map((item, idx) => (
                        <li key={`${idx}-${item}`}>{item}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {activeBrief.nextActions.length > 0 && (
                  <div>
                    <p className="text-xs font-medium text-foreground">{t('ly.nextActionsTitle')}</p>
                    <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs text-muted-foreground">
                      {activeBrief.nextActions.map((step, idx) => (
                        <li key={`${idx}-${step}`}>{step}</li>
                      ))}
                    </ul>
                  </div>
                )}

                <p className="text-xs text-muted-foreground">{t('ly.humanApprovalNotice')}</p>
              </div>
            )}
          </Card>

          {/* Budget vs Actual vs Committed Variance (Auto-hides Dept/Branch splits when 0 exist) */}
          <Card className="block min-w-0 space-y-4 p-4" data-testid="hr-budget-variance-card">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-foreground">{t('variance.title')}</h3>
                <p className="text-xs text-muted-foreground">
                  {t('variance.subtitle', { month: data.currentMonthVariance.month })}
                </p>
              </div>
              {availableSplitViews.length > 1 && (
                <div className="flex flex-wrap gap-1" role="group" aria-label={t('variance.scopeSwitchAria')}>
                  {availableSplitViews.map((view) => (
                    <Button
                      key={view}
                      type="button"
                      size="sm"
                      variant={effectiveSplitView === view ? 'default' : 'outline'}
                      className={PHONE_TARGET}
                      aria-pressed={effectiveSplitView === view}
                      onClick={() => setSplitView(view)}
                      data-testid={`hr-budget-split-tab-${view}`}
                    >
                      {t(`variance.tabs.${view}`)}
                    </Button>
                  ))}
                </div>
              )}
            </div>

            {/* Finance Revenue Bridge summary strip */}
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/25 px-3 py-2 text-xs"
              data-testid="hr-budget-revenue-bridge"
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-foreground">{t('revenueBridge.label')}</span>
                <Badge variant={revenueSourceBadgeVariant(data.revenueBridge.revenueSource)}>
                  {t(`revenueSources.${data.revenueBridge.revenueSource}`)}
                </Badge>
                {data.revenueBridge.monthlyRevenueVnd !== null && (
                  <span className="tabular-nums text-foreground">
                    {t('revenueBridge.monthlyRevenue', {
                      amount: f.money(data.revenueBridge.monthlyRevenueVnd, 'VND'),
                    })}
                  </span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2 tabular-nums">
                {data.revenueBridge.payrollPctOfRevenue !== null ? (
                  <span>
                    {t('revenueBridge.ratioValue', { pct: data.revenueBridge.payrollPctOfRevenue })}
                  </span>
                ) : (
                  <span className="text-muted-foreground">{t('revenueBridge.unavailableHint')}</span>
                )}
                {data.revenueBridge.targetPayrollPctOfRevenue !== null && (
                  <Badge variant={data.revenueBridge.exceedsTargetRatio ? 'warning' : 'outline'}>
                    {t('revenueBridge.targetPct', { pct: data.revenueBridge.targetPayrollPctOfRevenue })}
                  </Badge>
                )}
                {data.revenueBridge.ratioSpikePp !== null && !money(data.revenueBridge.ratioSpikePp).isZero() && (
                  <Badge variant={money(data.revenueBridge.ratioSpikePp).greaterThan(0) ? 'warning' : 'secondary'}>
                    {t('revenueBridge.spikePp', {
                      pp: money(data.revenueBridge.ratioSpikePp).greaterThan(0)
                        ? `+${data.revenueBridge.ratioSpikePp}`
                        : data.revenueBridge.ratioSpikePp,
                    })}
                  </Badge>
                )}
              </div>
            </div>

            <DataTable
              stacked
              stickyFirstCol
              head={[
                t('variance.colScope'),
                t('variance.colCap'),
                t('variance.colActual'),
                t('variance.colCommitted'),
                t('variance.colForecast'),
                t('variance.colVariance'),
                t('variance.colHeadcount'),
                t('variance.colStatus'),
              ]}
              numeric={[1, 2, 3, 4, 5, 6]}
            >
              {splitRows.map((row) => (
                <TableRow key={`${row.scopeType}:${row.scopeId ?? 'org'}`} data-testid="hr-budget-variance-row">
                  <TableCell className="font-medium text-foreground">{row.scopeName}</TableCell>
                  <TableCell data-label={t('variance.colCap')} className={NUM}>
                    {row.budgetCapVnd !== null ? <MoneyText>{f.money(row.budgetCapVnd, 'VND')}</MoneyText> : '-'}
                  </TableCell>
                  <TableCell data-label={t('variance.colActual')} className={NUM}>
                    <MoneyText>{f.money(row.actualPayrollVnd, 'VND')}</MoneyText>
                  </TableCell>
                  <TableCell data-label={t('variance.colCommitted')} className={NUM}>
                    <MoneyText>{f.money(row.committedOffersVnd, 'VND')}</MoneyText>
                  </TableCell>
                  <TableCell data-label={t('variance.colForecast')} className={NUM}>
                    <MoneyText>{f.money(row.totalForecastVnd, 'VND')}</MoneyText>
                  </TableCell>
                  <TableCell data-label={t('variance.colVariance')} className={NUM}>
                    {row.varianceVsCommittedVnd !== null ? (
                      <MoneyText>{formatSignedVnd(f.money, row.varianceVsCommittedVnd)}</MoneyText>
                    ) : (
                      '-'
                    )}
                  </TableCell>
                  <TableCell data-label={t('variance.colHeadcount')} className={NUM}>
                    {t('variance.headcountCell', {
                      active: String(row.activeHeadcount),
                      approved: String(row.approvedHeadcount),
                    })}
                  </TableCell>
                  <TableCell data-label={t('variance.colStatus')}>
                    <Badge variant={varianceBadgeVariant(row.status)}>
                      {t(`varianceStatuses.${row.status}`)}
                    </Badge>
                  </TableCell>
                </TableRow>
              ))}
            </DataTable>
          </Card>

          {/* 3/6/12-Month Payroll Cash-Outflow Timeline */}
          <Card className="block min-w-0 space-y-4 p-4" data-testid="hr-budget-timeline-card">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-foreground">
                  {t('timeline.title', { months: String(data.horizonMonths) })}
                </h3>
                <p className="text-xs text-muted-foreground">{t('timeline.subtitle')}</p>
              </div>
              {data.cashCliffs60d.length > 0 && (
                <Badge variant="warning" data-testid="hr-budget-cash-cliff-badge">
                  {t('timeline.cashCliffCount', { count: String(data.cashCliffs60d.length) })}
                </Badge>
              )}
            </div>

            {data.hasCommentaryRules && (
              <p className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground">
                {t('timeline.commentaryRulesHint')}
              </p>
            )}

            <DataTable
              stacked
              stickyFirstCol
              head={[
                t('timeline.colMonth'),
                t('timeline.colHeadcount'),
                t('timeline.colActiveRunRate'),
                t('timeline.colEmployerBurden'),
                t('timeline.colOffersAndPlanned'),
                t('timeline.colTetAccrual'),
                t('timeline.colTet'),
                t('timeline.colTotalCash'),
                t('timeline.colBudgetVariance'),
                t('timeline.colRevenuePct'),
              ]}
              numeric={[1, 2, 3, 4, 5, 6, 7, 8, 9]}
              foot={(() => {
                const totalActiveGross = data.months
                  .reduce((acc, m) => acc.plus(money(m.activeGrossVnd)), money(0))
                  .toDecimalPlaces(currencyMinorUnits, Decimal.ROUND_HALF_UP)
                  .toFixed(currencyMinorUnits);
                const totalOffersAndPlannedGross = data.months
                  .reduce(
                    (acc, m) =>
                      acc.plus(money(m.committedOfferGrossVnd)).plus(money(m.plannedHireGrossVnd)),
                    money(0),
                  )
                  .toDecimalPlaces(currencyMinorUnits, Decimal.ROUND_HALF_UP)
                  .toFixed(currencyMinorUnits);
                return (
                  <TableRow data-testid="hr-budget-timeline-totals">
                    <TableCell className="font-semibold">{t('timeline.totalsRow')}</TableCell>
                    <TableCell />
                    <TableCell
                      data-label={t('timeline.colActiveRunRate')}
                      className={`${NUM} font-semibold`}
                      data-testid="hr-budget-timeline-total-active-gross"
                    >
                      <MoneyText>{f.money(totalActiveGross, 'VND')}</MoneyText>
                    </TableCell>
                    <TableCell
                      data-label={t('timeline.colEmployerBurden')}
                      className={`${NUM} font-semibold`}
                      data-testid="hr-budget-timeline-total-burden"
                    >
                      <MoneyText>{f.money(data.totals.totalEmployerBurdenVnd, 'VND')}</MoneyText>
                    </TableCell>
                    <TableCell
                      data-label={t('timeline.colOffersAndPlanned')}
                      className={`${NUM} font-semibold`}
                      data-testid="hr-budget-timeline-total-offers-planned"
                    >
                      <MoneyText>{f.money(totalOffersAndPlannedGross, 'VND')}</MoneyText>
                    </TableCell>
                    <TableCell
                      data-label={t('timeline.colTetAccrual')}
                      className={`${NUM} font-semibold`}
                      data-testid="hr-budget-timeline-total-tet-accrual"
                    >
                      <MoneyText>{f.money(data.totals.totalTetAccrualVnd, 'VND')}</MoneyText>
                    </TableCell>
                    <TableCell
                      data-label={t('timeline.colTet')}
                      className={`${NUM} font-semibold`}
                      data-testid="hr-budget-timeline-total-tet-payout"
                    >
                      <MoneyText>{f.money(data.totals.totalTetPayoutCliffVnd, 'VND')}</MoneyText>
                    </TableCell>
                    <TableCell data-label={t('timeline.colTotalCash')} className={`${NUM} font-semibold`}>
                      <MoneyText>{f.money(data.totals.totalCashOutflowVnd, 'VND')}</MoneyText>
                    </TableCell>
                    <TableCell />
                    <TableCell />
                  </TableRow>
                );
              })()}
            >
              {data.months.map((m) => {
                const offersAndPlannedGross = money(m.committedOfferGrossVnd)
                  .plus(money(m.plannedHireGrossVnd))
                  .toDecimalPlaces(currencyMinorUnits, Decimal.ROUND_HALF_UP)
                  .toFixed(currencyMinorUnits);
                const hasTetCliff = m.isTetPayoutMonth || money(m.tetPayoutCliffVnd).greaterThan(0);
                return (
                  <TableRow
                    key={m.month}
                    className={hasTetCliff || m.isCashCliff60d ? 'bg-warning/5' : undefined}
                    data-testid={`hr-budget-month-row-${m.month}`}
                  >
                    <TableCell className="font-medium tabular-nums">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span>{m.month}</span>
                        {hasTetCliff && (
                          <Badge variant="warning" data-testid={`hr-budget-tet-cliff-${m.month}`}>
                            {t('timeline.tetCliffBadge')}
                          </Badge>
                        )}
                        {m.isCashCliff60d && (
                          <Badge variant="destructive" data-testid={`hr-budget-cliff-60d-${m.month}`}>
                            {t('timeline.cliff60dBadge')}
                          </Badge>
                        )}
                        {m.cliffReasons.map((reason) => (
                          <Badge key={reason} variant="outline">
                            {t(`timeline.cliffReasons.${reason}`)}
                          </Badge>
                        ))}
                      </div>
                    </TableCell>
                    <TableCell data-label={t('timeline.colHeadcount')} className={NUM}>
                      <span>{m.totalHeadcount}</span>
                      {(m.committedOfferHeadcount > 0 || m.plannedHireHeadcount > 0) && (
                        <span className="ml-1 text-xs text-muted-foreground">
                          ({m.activeHeadcount}+{m.committedOfferHeadcount}+{m.plannedHireHeadcount})
                        </span>
                      )}
                    </TableCell>
                    <TableCell data-label={t('timeline.colActiveRunRate')} className={NUM}>
                      <MoneyText>{f.money(m.activeGrossVnd, 'VND')}</MoneyText>
                    </TableCell>
                    <TableCell data-label={t('timeline.colEmployerBurden')} className={NUM}>
                      <MoneyText>{f.money(m.totalEmployerBurdenVnd, 'VND')}</MoneyText>
                    </TableCell>
                    <TableCell data-label={t('timeline.colOffersAndPlanned')} className={NUM}>
                      <MoneyText>{f.money(offersAndPlannedGross, 'VND')}</MoneyText>
                    </TableCell>
                    <TableCell data-label={t('timeline.colTetAccrual')} className={NUM}>
                      <MoneyText>{f.money(m.tetAccrualVnd, 'VND')}</MoneyText>
                    </TableCell>
                    <TableCell data-label={t('timeline.colTet')} className={NUM}>
                      {hasTetCliff ? (
                        <MoneyText className="font-semibold text-warning">
                          {f.money(m.tetPayoutCliffVnd, 'VND')}
                        </MoneyText>
                      ) : (
                        <MoneyText>{f.money(m.tetPayoutCliffVnd, 'VND')}</MoneyText>
                      )}
                    </TableCell>
                    <TableCell data-label={t('timeline.colTotalCash')} className={`${NUM} font-medium`}>
                      <MoneyText>{f.money(m.totalCashOutflowVnd, 'VND')}</MoneyText>
                    </TableCell>
                    <TableCell data-label={t('timeline.colBudgetVariance')} className={NUM}>
                      {m.budgetVarianceVnd !== null ? (
                        <MoneyText>{formatSignedVnd(f.money, m.budgetVarianceVnd)}</MoneyText>
                      ) : (
                        '-'
                      )}
                    </TableCell>
                    <TableCell data-label={t('timeline.colRevenuePct')} className={NUM}>
                      {m.payrollPctOfRevenue !== null ? `${m.payrollPctOfRevenue}%` : '-'}
                    </TableCell>
                  </TableRow>
                );
              })}
            </DataTable>
          </Card>

          {/* Committed Pipeline (Offers, Probation Step-ups, Addendum Raises, Scheduled Exits) */}
          <DisclosureCard
            title={t('pipeline.title', { count: String(data.committedPipeline.length) })}
            summary={t('pipeline.summary')}
            data-testid="hr-budget-pipeline-disclosure"
          >
            {data.committedPipeline.length === 0 ? (
              <Empty title={t('pipeline.empty')} compact />
            ) : (
              <DataTable
                stacked
                head={[
                  t('pipeline.colKind'),
                  t('pipeline.colLabel'),
                  t('pipeline.colEffectiveOn'),
                  t('pipeline.colGrossDelta'),
                  t('pipeline.colEmployerCostDelta'),
                ]}
                numeric={[3, 4]}
              >
                {data.committedPipeline.map((item) => (
                  <TableRow key={`${item.itemKind}:${item.id}`} data-testid="hr-budget-pipeline-row">
                    <TableCell>
                      <Badge variant={item.itemKind === 'scheduled_exit' ? 'secondary' : 'outline'}>
                        {t(`pipeline.kinds.${item.itemKind}`)}
                      </Badge>
                    </TableCell>
                    <TableCell className="font-medium text-foreground">{item.label}</TableCell>
                    <TableCell data-label={t('pipeline.colEffectiveOn')} className="tabular-nums">
                      {f.date(item.effectiveOn)}
                    </TableCell>
                    <TableCell data-label={t('pipeline.colGrossDelta')} className={NUM}>
                      <MoneyText>{formatSignedVnd(f.money, item.monthlyGrossDeltaVnd)}</MoneyText>
                    </TableCell>
                    <TableCell data-label={t('pipeline.colEmployerCostDelta')} className={NUM}>
                      <MoneyText>{formatSignedVnd(f.money, item.monthlyEmployerCostDeltaVnd)}</MoneyText>
                    </TableCell>
                  </TableRow>
                ))}
              </DataTable>
            )}
          </DisclosureCard>

          {/* Approved Headcount Lines (Owner/Admin CRUD) */}
          <DisclosureCard
            title={t('headcount.title', {
              count: String(headcountData?.totalApprovedHeadcount ?? 0),
              year: String(fiscalYear),
            })}
            summary={t('headcount.summary')}
            data-testid="hr-budget-headcount-disclosure"
          >
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs text-muted-foreground">{t('headcount.managerIsolationNote')}</p>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  onClick={() => setShowHeadcountForm((cur) => !cur)}
                  data-testid="hr-budget-add-headcount-toggle"
                >
                  {showHeadcountForm ? t('headcount.closeFormBtn') : t('headcount.addLineBtn')}
                </Button>
              </div>

              {showHeadcountForm && (
                <form
                  onSubmit={handleSaveHeadcountSubmit}
                  className="grid gap-3 rounded-lg border border-border bg-muted/25 p-3 sm:grid-cols-2 lg:grid-cols-4"
                  data-testid="hr-budget-headcount-form"
                >
                  <div className="space-y-1">
                    <Label htmlFor={`${uid}-hc-role`} className="text-xs">
                      {t('headcount.roleTitleLabel')}
                    </Label>
                    <Input
                      id={`${uid}-hc-role`}
                      className={PHONE_INPUT}
                      maxLength={120}
                      value={hcRoleTitle}
                      onChange={(e) => setHcRoleTitle(e.target.value)}
                      placeholder={t('headcount.roleTitlePlaceholder')}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={`${uid}-hc-qty`} className="text-xs">
                      {t('headcount.approvedCountLabel')}
                    </Label>
                    <Input
                      id={`${uid}-hc-qty`}
                      type="number"
                      min={0}
                      max={10000}
                      className={PHONE_INPUT}
                      value={hcApprovedCount}
                      onChange={(e) => setHcApprovedCount(e.target.value)}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={`${uid}-hc-gross`} className="text-xs">
                      {t('headcount.plannedGrossLabel')}
                    </Label>
                    <Input
                      id={`${uid}-hc-gross`}
                      className={PHONE_INPUT}
                      inputMode="decimal"
                      value={hcPlannedGross}
                      onChange={(e) => setHcPlannedGross(e.target.value)}
                      placeholder="15000000"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={`${uid}-hc-month`} className="text-xs">
                      {t('headcount.plannedMonthLabel')}
                    </Label>
                    <Input
                      id={`${uid}-hc-month`}
                      type="month"
                      className={PHONE_INPUT}
                      value={hcPlannedMonth}
                      onChange={(e) => setHcPlannedMonth(e.target.value)}
                    />
                  </div>
                  {departmentOptions.length > 0 && (
                    <div className="space-y-1">
                      <Label htmlFor={`${uid}-hc-dept`} className="text-xs">
                        {t('headcount.departmentLabel')}
                      </Label>
                      <NativeSelect
                        id={`${uid}-hc-dept`}
                        className={PHONE_SELECT}
                        value={hcDeptId}
                        onChange={(e) => {
                          setHcDeptId(e.target.value);
                          if (e.target.value) setHcBranchId('');
                        }}
                      >
                        <NativeSelectOption value="">{t('headcount.orgOption')}</NativeSelectOption>
                        {departmentOptions.map((d) => (
                          <NativeSelectOption key={d.id} value={d.id}>
                            {d.name}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    </div>
                  )}
                  {workLocationOptions.length > 0 && (
                    <div className="space-y-1">
                      <Label htmlFor={`${uid}-hc-branch`} className="text-xs">
                        {t('headcount.branchLabel')}
                      </Label>
                      <NativeSelect
                        id={`${uid}-hc-branch`}
                        className={PHONE_SELECT}
                        value={hcBranchId}
                        onChange={(e) => {
                          setHcBranchId(e.target.value);
                          if (e.target.value) setHcDeptId('');
                        }}
                      >
                        <NativeSelectOption value="">{t('headcount.orgOption')}</NativeSelectOption>
                        {workLocationOptions.map((loc) => (
                          <NativeSelectOption key={loc.id} value={loc.id}>
                            {loc.name}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    </div>
                  )}
                  <div className="flex items-end sm:col-span-2 lg:col-span-4">
                    <Button
                      type="submit"
                      size="sm"
                      className={PHONE_TARGET}
                      disabled={!canSaveHeadcount}
                      loading={saveHeadcountMut.isPending}
                      data-testid="hr-budget-headcount-save"
                    >
                      {t('headcount.saveBtn')}
                    </Button>
                  </div>
                  {saveHeadcountMut.error && (
                    <div className="sm:col-span-2 lg:col-span-4">
                      <ErrorText>{errorMessage(saveHeadcountMut.error)}</ErrorText>
                    </div>
                  )}
                </form>
              )}

              {archiveHeadcountMut.error && <ErrorText>{errorMessage(archiveHeadcountMut.error)}</ErrorText>}

              {(headcountData?.lines ?? []).length === 0 ? (
                <Empty title={t('headcount.empty')} compact />
              ) : (
                <DataTable
                  stacked
                  head={[
                    t('headcount.colRole'),
                    t('headcount.colScope'),
                    t('headcount.colApproved'),
                    t('headcount.colPlannedGross'),
                    t('headcount.colStartMonth'),
                    '',
                  ]}
                  numeric={[2, 3]}
                >
                  {(headcountData?.lines ?? []).map((line) => (
                    <TableRow key={line.id} data-testid="hr-budget-headcount-row">
                      <TableCell className="font-medium text-foreground">{line.roleTitle}</TableCell>
                      <TableCell data-label={t('headcount.colScope')}>
                        {line.departmentName ?? line.workLocationName ?? t('headcount.orgOption')}
                      </TableCell>
                      <TableCell data-label={t('headcount.colApproved')} className={NUM}>
                        {line.approvedHeadcount}
                      </TableCell>
                      <TableCell data-label={t('headcount.colPlannedGross')} className={NUM}>
                        {line.plannedMonthlyGrossVnd !== null ? (
                          <MoneyText>{f.money(line.plannedMonthlyGrossVnd, 'VND')}</MoneyText>
                        ) : (
                          '-'
                        )}
                      </TableCell>
                      <TableCell data-label={t('headcount.colStartMonth')} className="tabular-nums">
                        {line.plannedStartMonth ?? '-'}
                      </TableCell>
                      <TableCell className="text-right">
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className={PHONE_TARGET}
                          loading={archiveHeadcountMut.isPending && archiveHeadcountMut.variables === line.id}
                          onClick={() => archiveHeadcountMut.mutate(line.id)}
                          data-testid={`hr-budget-headcount-archive-${line.id}`}
                        >
                          {t('headcount.archiveBtn')}
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </DataTable>
              )}
            </div>
          </DisclosureCard>
        </>
      )}

      <HrHireSimulatorDrawer
        open={simulatorOpen}
        onOpenChange={setSimulatorOpen}
        legalEntityId={activeLegalEntityId || data?.legalEntityId}
        month={data?.startMonth ?? startMonth}
        departments={departmentOptions}
        workLocations={workLocationOptions}
        defaultIncludeUnionFee={includeUnionFee}
        defaultIncludeTetAccrual={includeTetAccrual}
        resultOverride={simulatorResultOverride}
      />
    </section>
  );
}
