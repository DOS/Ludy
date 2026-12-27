// SPDX-License-Identifier: AGPL-3.0-only
// Stage 47 S47-4 (#13213): Performance-Linked Compensation Review Workbench UI.
// Connects finalized Appraisals & OKR progress into Ludy's canonical Stage 43 effective-dated
// job/pay change engine (`hr.performanceComp.*`), paired recurring allowance changes, optional
// 1-time KPI bonus drafts, inline R3 MFA approval (`HrJobPayChangeActions`), eSign addendum
// handoff (`HrJobPayChangeAddendumHandoff`), budget envelope tracking, and Ly's 4 deterministic
// checks + optional metered zero-PII brief.
//
// Zero JS float arithmetic for money: all client math uses `decimal.js` (`@ludy/l10n-vn`).
// Core workflow works 100% with AI off. Zero coworker chat buttons or drawers (`gm`/Vy only).
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useLocale, useTranslations } from 'use-intl';
import {
  HR_RECURRING_ALLOWANCE_CALC_BASES,
  HR_RECURRING_ALLOWANCE_CODES,
  vietnamToday,
  type HrEmployee,
  type HrJobPayChangePayBasis,
  type HrJobPayChangeView,
  type HrPerformanceCompAllowanceChange,
  type HrPerformanceCompBriefResult,
  type HrPerformanceCompBudgetImpact,
  type HrPerformanceCompCheck,
  type HrPerformanceCompCycleWorkbenchResult,
  type HrPerformanceCompProposeInput,
  type HrPerformanceCompProposeResult,
  type HrPerformanceCompSimulateInput,
  type HrPerformanceCompSimulateResult,
  type HrPerformanceCompWorkbenchItem,
  type HrRecurringAllowanceCalcBasis,
  type HrRecurringAllowanceCode,
  type HrReviewFinalOutcome,
  type HrReviewRatingBand,
  type LegalEntity,
} from '@ludy/kernel-contract';
import { Decimal, formatPayrollAmount, money, roundPayrollAmount } from '@ludy/l10n-vn';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import type { Locale } from '../../i18n/locale.ts';
import { useFormat } from '../../i18n/provider.tsx';
import { client, errorMessage, orpc } from '../../lib/api.ts';
import {
  formatHrCanonicalForLocale,
  hrCurrencyMinorUnits,
  normalizeHrCurrencyInput,
  sanitizeHrMoneyInput,
  useHrMoney,
} from '../../lib/hr-currency.ts';
import { safeHrHref } from '../../lib/vy-hr-watches.ts';
import { DateInput } from '../date-input.tsx';
import type { HrContractSignSource } from '../hr-contract-sign-handoff.tsx';
import { ErrorText, LoadError, TableSkeleton } from '../ui.tsx';
import {
  HrJobPayChangeActions,
  HrJobPayChangeAddendumHandoff,
  HrJobPayChangeDetails,
  JOB_PAY_ONCE,
  JOB_PAY_STATUS_BADGE,
  refreshJobPayChanges,
} from './hr-job-pay-change-actions.tsx';
import { addendumCanState, firstOfNextMonth } from './hr-job-pay-change-drawer.tsx';

const TARGET = 'min-h-11';
const SELECT_TARGET = 'w-full max-w-full [&_select]:min-h-11';
const PREVIEW_DELAY_MS = 450;
const PERF_COMP_KINDS = ['raise', 'promotion', 'pay_adjustment'] as const;
type PerfCompChangeKind = (typeof PERF_COMP_KINDS)[number];

const BAND_BADGE: Record<HrReviewRatingBand, 'success' | 'default' | 'warning' | 'destructive'> = {
  exceeds: 'success',
  meets: 'default',
  developing: 'warning',
  needs_attention: 'destructive',
};

const CHECK_BADGE: Record<HrPerformanceCompCheck['severity'], 'success' | 'warning' | 'destructive'> = {
  info: 'success',
  warn: 'warning',
  block: 'destructive',
};

const KPI_STATUS_BADGE: Record<'draft' | 'approved' | 'rejected' | 'cancelled', 'warning' | 'success' | 'destructive' | 'outline'> = {
  draft: 'warning',
  approved: 'success',
  rejected: 'destructive',
  cancelled: 'outline',
};

const PERCENT_RE = /^-?\d{1,3}(?:\.\d{1,2})?$/;
const MONEY_POS_RE = /^\d{1,12}(?:\.\d{1,2})?$/;
const PAY_POS_RE = /^\d{1,12}(?:\.\d{1,4})?$/;
const PRORATE_DAYS_RE = /^\d{1,2}(?:\.\d)?$/;

type VnFigureKey = 'gross' | 'employeeDeductions' | 'taxWithholding' | 'net' | 'employerStatutoryCost' | 'totalEmployerCost';
type GlobalFigureKey = 'gross' | 'employeeDeductions' | 'taxWithholding' | 'net' | 'totalEmployerCost';
const VN_FIGURES: readonly VnFigureKey[] = ['gross', 'employeeDeductions', 'taxWithholding', 'net', 'employerStatutoryCost', 'totalEmployerCost'];
const GLOBAL_FIGURES: readonly GlobalFigureKey[] = ['gross', 'employeeDeductions', 'taxWithholding', 'net', 'totalEmployerCost'];

const ESIGN_STATUS_KEYS = ['draft', 'pending_sign', 'sent', 'completed', 'declined', 'voided', 'expired'] as const;
type EsignStatusKey = (typeof ESIGN_STATUS_KEYS)[number];
const isEsignStatusKey = (status: string): status is EsignStatusKey =>
  (ESIGN_STATUS_KEYS as readonly string[]).includes(status);

/** Builds a safe org-prefixed in-app HR path; falls back to `/hr` if the target path is unsafe. */
export function buildHrScopedHref(orgSlug: string | undefined, hrPath: string): string {
  const safe = safeHrHref(hrPath);
  if (safe === null) return '/hr';
  const trimmed = orgSlug?.trim() ?? '';
  if (!trimmed || /[\\/\s?#]/.test(trimmed)) return safe;
  return `/${encodeURIComponent(trimmed)}${safe}`;
}

/**
 * Computes a proposed base/hourly/piece rate from a current decimal amount and a merit percentage
 * using `decimal.js` only (never JS float math). Returns `null` for invalid or non-positive results.
 */
export function computeMeritTargetAmount(
  currentAmount: string | null | undefined,
  meritPctRaw: string,
  minorUnits: number,
): string | null {
  if (!currentAmount || !/^\d+(?:\.\d+)?$/.test(currentAmount.trim())) return null;
  const pctCompact = meritPctRaw.trim().replaceAll(',', '.');
  if (!PERCENT_RE.test(pctCompact)) return null;
  const pct = money(pctCompact);
  if (pct.lt('-99') || pct.gt('200')) return null;
  const base = money(currentAmount.trim());
  if (base.lte(0)) return null;
  const multiplier = money('1').plus(pct.div('100'));
  if (multiplier.lte(0)) return null;
  const precision = Math.min(Math.max(minorUnits, 0), 4);
  const scaled = roundPayrollAmount(base.times(multiplier), precision);
  if (scaled.lte(0)) return null;
  return formatPayrollAmount(scaled, precision);
}

/**
 * Computes budget envelope utilization percentage using `decimal.js` ratio math.
 * `pct` is the rounded non-negative integer (may exceed 100 when over cap), and `clampedPct`
 * is clamped to `[0, 100]` for CSS width and `aria-valuenow`.
 */
export function computeBudgetEnvelopePct(
  usedAmount: string | null | undefined,
  capAmount: string | null | undefined,
): { pct: number; clampedPct: number; exceeds: boolean } {
  if (!usedAmount || !capAmount) return { pct: 0, clampedPct: 0, exceeds: false };
  if (!/^-?\d+(?:\.\d+)?$/.test(usedAmount.trim()) || !/^-?\d+(?:\.\d+)?$/.test(capAmount.trim())) {
    return { pct: 0, clampedPct: 0, exceeds: false };
  }
  const used = money(usedAmount.trim());
  const cap = money(capAmount.trim());
  if (cap.lte(0)) return { pct: used.gt(0) ? 100 : 0, clampedPct: used.gt(0) ? 100 : 0, exceeds: used.gt(0) };
  const ratio = used.div(cap).times('100').toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  const exceeds = used.gt(cap);
  const clamped = Decimal.max(0, Decimal.min(100, ratio));
  return {
    pct: Number(Decimal.max(0, ratio).toFixed(0)),
    clampedPct: Number(clamped.toFixed(0)),
    exceeds,
  };
}

/** Same monthly-VND addendum rule as Stage 43 so PDFs never print non-VND or hourly/piece pay. */
export function perfCompAddendumCanState(
  sim: Pick<HrPerformanceCompSimulateResult, 'hasPayChange' | 'localizationPack' | 'currency' | 'before' | 'after'>,
): boolean {
  return addendumCanState(sim);
}

/** Matches `modules/hr/src/job-pay-changes.ts` `resolvePayrollEffectiveMonth`: 1st stays in month, >1st moves to 1st of next month. */
export function resolvePerfCompPayrollBoundary(effectiveOn: string): string | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveOn)) return undefined;
  return effectiveOn.endsWith('-01') ? effectiveOn : firstOfNextMonth(effectiveOn);
}

/** Excludes historically ended allowance rows (`effectiveTo < payrollBoundary`) so HR never edits/ends stale rows. */
export function filterActiveAllowancesForBoundary<T extends { effectiveTo: string | null }>(
  allowances: readonly T[],
  payrollBoundary: string | undefined,
): T[] {
  if (!payrollBoundary) return [...allowances];
  return allowances.filter((row) => row.effectiveTo === null || row.effectiveTo >= payrollBoundary);
}

/** True when any staged allowance upsert carries an `effectiveTo` earlier than the active `payrollBoundary`. */
export function stagedHasBoundaryConflict(
  changes: readonly HrPerformanceCompAllowanceChange[],
  payrollBoundary: string | undefined,
): boolean {
  if (!payrollBoundary) return false;
  return changes.some((ch) => ch.op === 'upsert' && Boolean(ch.effectiveTo) && ch.effectiveTo! < payrollBoundary);
}

function decimalsEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  if (a === null || a === undefined || b === null || b === undefined) return a === b;
  if (!/^\d+(?:\.\d+)?$/.test(a.trim()) || !/^\d+(?:\.\d+)?$/.test(b.trim())) return a.trim() === b.trim();
  return money(a.trim()).eq(money(b.trim()));
}

function snapshotRateOf(snap: Pick<HrPerformanceCompSimulateResult['before'], 'payBasis' | 'baseWage' | 'hourlyRate' | 'pieceRate'>): string | null {
  if (snap.payBasis === 'hourly') return snap.hourlyRate;
  if (snap.payBasis === 'piece_rate') return snap.pieceRate;
  return snap.baseWage;
}

/** Detects when a future-dated pay term starts between today and `effectiveOn` so merit % never uses a stale base. */
export function hasEffectiveTermMismatch(
  basisUsed: HrJobPayChangePayBasis,
  rateUsed: string | null,
  simBefore: HrPerformanceCompSimulateResult['before'],
): boolean {
  if (basisUsed !== simBefore.payBasis) return true;
  return !decimalsEqual(rateUsed, snapshotRateOf(simBefore));
}

function currentRateOf(item: Pick<HrPerformanceCompWorkbenchItem, 'payBasis' | 'currentBaseWage' | 'currentHourlyRate' | 'currentPieceRate'>): string | null {
  if (item.payBasis === 'hourly') return item.currentHourlyRate;
  if (item.payBasis === 'piece_rate') return item.currentPieceRate;
  return item.currentBaseWage;
}

/**
 * Parses locale-formatted prorate cap days (e.g. `"26,5"` in vi or `"26.5"` in en) into canonical dot decimal.
 * Returns `null` when invalid or outside `(0, 31]`.
 */
export function parseAllowanceCapDays(raw: string): string | null {
  const trimmed = raw.trim().replaceAll(',', '.');
  if (!trimmed || !PRORATE_DAYS_RE.test(trimmed)) return null;
  const dec = money(trimmed);
  if (dec.lte(0) || dec.gt(31)) return null;
  return trimmed;
}

/**
 * Validates and builds a canonical allowance upsert change payload so edits never silently drop
 * `namedInContract`, `effectiveFrom`, `effectiveTo`, `taxExemptAmount`, or locale-formatted `prorateCapDays`.
 */
export function buildStagedAllowanceUpsert(args: {
  allowanceId: string | null;
  code: HrRecurringAllowanceCode;
  label: string;
  amountRaw: string;
  exemptRaw: string;
  namedInContract: boolean;
  calcBasis: HrRecurringAllowanceCalcBasis;
  capDaysRaw: string;
  payrollBoundary?: string | undefined;
  effectiveTo: string;
  currency: string;
  localizationPack: 'vn' | 'global';
  locale: Locale;
  defaultLabel: string;
}):
  | { ok: true; item: HrPerformanceCompAllowanceChange }
  | { ok: false; error: 'amount' | 'exempt' | 'capDays' | 'dateRange' } {
  const amountNorm = normalizePositiveMoneyInput(args.amountRaw, args.currency, args.locale);
  if (!amountNorm) return { ok: false, error: 'amount' };

  let exemptNorm: string | null = null;
  if (args.localizationPack === 'vn' && args.exemptRaw.trim() !== '') {
    exemptNorm = normalizeNonNegMoneyInput(args.exemptRaw, args.currency, args.locale);
    if (exemptNorm === null || money(exemptNorm).gt(amountNorm)) {
      return { ok: false, error: 'exempt' };
    }
  }

  let capDaysNorm: string | null = null;
  if (args.calcBasis === 'per_worked_day' && args.capDaysRaw.trim() !== '') {
    capDaysNorm = parseAllowanceCapDays(args.capDaysRaw);
    if (capDaysNorm === null) {
      return { ok: false, error: 'capDays' };
    }
  }

  const effTo = args.effectiveTo.trim();
  if (effTo && args.payrollBoundary && effTo < args.payrollBoundary) {
    return { ok: false, error: 'dateRange' };
  }

  return {
    ok: true,
    item: {
      op: 'upsert',
      ...(args.allowanceId ? { allowanceId: args.allowanceId } : {}),
      code: args.code,
      label: args.label.trim() || args.defaultLabel,
      amount: amountNorm,
      ...(exemptNorm !== null ? { taxExemptAmount: exemptNorm } : {}),
      namedInContract: args.namedInContract,
      calcBasis: args.calcBasis,
      ...(capDaysNorm !== null ? { prorateCapDays: capDaysNorm } : {}),
      ...(effTo ? { effectiveTo: effTo } : {}),
    },
  };
}

/**
 * Formats a canonical allowance/bonus money string (capped at 2 decimals by contract) for edit inputs,
 * stripping all-zero trailing decimals beyond 2 dp (e.g. KWD `'50.000'` -> `'50'`, `'50.250'` -> `'50.25'`,
 * CLF `'50.0000'` -> `'50'`) while preserving non-zero extra digits so inline validation flags them
 * instead of silently rounding.
 */
export function formatAllowanceAmountForEdit(
  value: string | null | undefined,
  locale: Locale,
  currency: string,
): string {
  const formatted = formatHrCanonicalForLocale(value, locale, currency);
  if (!formatted) return '';
  const maxDecimals = Math.min(hrCurrencyMinorUnits(currency), 2);
  const canonical = locale === 'vi' ? formatted.replace(',', '.') : formatted;
  if (!/^\d+(?:\.\d+)?$/.test(canonical)) return formatted;
  const dotIdx = canonical.indexOf('.');
  if (dotIdx === -1) return formatted;
  const intPart = canonical.slice(0, dotIdx);
  const fracPart = canonical.slice(dotIdx + 1);
  if (fracPart.length <= maxDecimals) return formatted;
  if (!/^0+$/.test(fracPart.slice(maxDecimals))) return formatted;
  const trimmedFrac = fracPart.slice(0, maxDecimals).replace(/0+$/, '');
  const result = trimmedFrac.length > 0 ? `${intPart}.${trimmedFrac}` : intPart;
  return locale === 'vi' ? result.replace('.', ',') : result;
}

/**
 * Replaces any existing staged allowance entry targeting the same non-`other` upsert `code` or
 * the same `allowanceId`, preventing `HR_ALLOWANCE_DUPLICATE_ACTIVE` / `HR_ALLOWANCE_CONFLICT`
 * when staging two upserts for distinct rows (e.g. current and future) sharing a non-`other` code.
 */
export function mergeStagedAllowanceChange(
  prev: readonly HrPerformanceCompAllowanceChange[],
  next: HrPerformanceCompAllowanceChange,
): HrPerformanceCompAllowanceChange[] {
  const sameTarget = (existing: HrPerformanceCompAllowanceChange): boolean => {
    if (
      next.op === 'upsert' &&
      existing.op === 'upsert' &&
      next.code !== 'other' &&
      existing.code === next.code
    ) {
      return true;
    }
    if (next.allowanceId && existing.allowanceId) {
      return existing.allowanceId === next.allowanceId;
    }
    return false;
  };
  const filtered = prev.filter((item) => !sameTarget(item));
  if (filtered.length >= 20) return [...filtered];
  return [...filtered, next];
}

function isPositiveMoney(raw: string): boolean {
  return MONEY_POS_RE.test(raw) && !/^0+(?:\.0+)?$/.test(raw);
}

function isPositivePay(raw: string): boolean {
  return PAY_POS_RE.test(raw) && !/^0+(?:\.0+)?$/.test(raw);
}

/** Keeps full currency minor units (up to 4 dp for KWD/BHD/CLF) matching `zHrStage43Money` & `assertCurrencyPrecision`. */
function normalizePositivePayInput(
  raw: string,
  currency: string,
  locale: Locale,
): string | null {
  if (raw.trim() === '') return null;
  const maxDecimals = Math.min(hrCurrencyMinorUnits(currency), 4);
  const normalized = normalizeHrCurrencyInput(raw, currency, locale, maxDecimals);
  return isPositivePay(normalized) ? normalized : null;
}

function normalizePositiveMoneyInput(
  raw: string,
  currency: string,
  locale: Locale,
): string | null {
  if (raw.trim() === '') return null;
  const maxDecimals = Math.min(hrCurrencyMinorUnits(currency), 2);
  const normalized = normalizeHrCurrencyInput(raw, currency, locale, maxDecimals);
  return isPositiveMoney(normalized) ? normalized : null;
}

function normalizeNonNegMoneyInput(
  raw: string,
  currency: string,
  locale: Locale,
): string | null {
  if (raw.trim() === '') return null;
  const maxDecimals = Math.min(hrCurrencyMinorUnits(currency), 2);
  const normalized = normalizeHrCurrencyInput(raw, currency, locale, maxDecimals);
  return MONEY_POS_RE.test(normalized) ? normalized : null;
}

function resolveEmployerMeta(
  entities: readonly LegalEntity[] | undefined,
  legalEntityId: string,
  orgName?: string | null,
  orgTaxCode?: string | null,
  orgAddress?: string | null,
): HrContractSignSource['employer'] {
  const ent = entities?.find((row) => row.id === legalEntityId);
  if (ent) {
    return {
      name: ent.name,
      taxCode: ent.taxCode ?? orgTaxCode ?? null,
      address: orgAddress ?? null,
    };
  }
  if (orgName) {
    return {
      name: orgName,
      taxCode: orgTaxCode ?? null,
      address: orgAddress ?? null,
    };
  }
  return null;
}

/** Graceful budget envelope bar supporting baseline summary, live simulated impact, and no-budget orgs. */
export function HrPerfCompBudgetBar({
  budgetSummary,
  budgetImpact,
  currency,
}: {
  budgetSummary: HrPerformanceCompCycleWorkbenchResult['budgetSummary'];
  budgetImpact: HrPerformanceCompBudgetImpact | null;
  currency: string;
}) {
  const t = useTranslations('hrEmployees.appraisal.perfComp');
  const hrMoney = useHrMoney(currency);

  if (budgetSummary === null && budgetImpact === null) {
    return (
      <div
        className="rounded-lg border border-dashed border-border bg-muted/20 p-3 text-xs text-muted-foreground"
        data-testid="hr-perf-comp-budget-none"
      >
        <p className="font-medium text-foreground">{t('budget.noneTitle')}</p>
        <p className="mt-0.5">{t('budget.noneHint')}</p>
      </div>
    );
  }

  const capAmount = budgetImpact?.capAmount ?? budgetSummary?.capAmount ?? '0';
  const committed = budgetImpact?.currentCommittedMonthly ?? budgetSummary?.currentCommittedMonthly ?? '0';
  const projected = budgetImpact?.projectedTotal ?? committed;
  const headroom = budgetImpact?.headroomAfter ?? budgetSummary?.headroomAmount ?? '0';
  const scopeType = budgetImpact?.scopeType ?? budgetSummary?.scopeType ?? 'org';
  const periodMonth = budgetImpact?.periodMonth ?? budgetSummary?.periodMonth ?? '';
  const util = computeBudgetEnvelopePct(projected, capAmount);
  const exceeds = budgetImpact?.exceedsCap ?? util.exceeds;
  const barTone = exceeds ? 'bg-destructive' : util.pct >= 90 ? 'bg-warning' : 'bg-primary';

  return (
    <div
      className="space-y-2 rounded-lg border border-border bg-card p-3"
      data-testid="hr-perf-comp-budget-bar"
      data-exceeds={String(exceeds)}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="text-sm font-medium text-foreground">{t('budget.title')}</h4>
            <Badge variant="outline">{t(`budget.scopes.${scopeType}`)}</Badge>
            {periodMonth && <span className="text-xs text-muted-foreground tabular-nums">{periodMonth}</span>}
          </div>
          {budgetImpact && (
            <p className="mt-0.5 text-xs text-muted-foreground">
              {budgetImpact.employerBurdenIncluded ? t('budget.burdenIncluded') : t('budget.grossOnly')}
            </p>
          )}
        </div>
        <Badge variant={exceeds ? 'destructive' : util.pct >= 90 ? 'warning' : 'success'}>
          {exceeds ? t('budget.exceedsBadge') : t('budget.withinBadge', { pct: String(util.pct) })}
        </Badge>
      </div>

      <div
        role="progressbar"
        aria-label={t('budget.progressAria')}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={util.clampedPct}
        className="h-2.5 w-full overflow-hidden rounded-full bg-muted"
      >
        <div className={`h-full transition-all ${barTone}`} style={{ width: `${util.clampedPct}%` }} />
      </div>

      <dl className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
        <div className="min-w-0">
          <dt className="text-muted-foreground">{t('budget.cap')}</dt>
          <dd className="font-medium text-foreground tabular-nums [overflow-wrap:anywhere]">
            {hrMoney.format(capAmount)}
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-muted-foreground">{t('budget.committed')}</dt>
          <dd className="font-medium text-foreground tabular-nums [overflow-wrap:anywhere]">
            {hrMoney.format(committed)}
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-muted-foreground">{t('budget.projected')}</dt>
          <dd className="font-medium text-foreground tabular-nums [overflow-wrap:anywhere]">
            {hrMoney.format(projected)}
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-muted-foreground">{t('budget.headroom')}</dt>
          <dd
            className={`font-medium tabular-nums [overflow-wrap:anywhere] ${exceeds ? 'text-destructive' : 'text-foreground'}`}
          >
            {hrMoney.format(headroom)}
          </dd>
        </div>
      </dl>
    </div>
  );
}

/** Deterministic 4-check strip + optional metered zero-PII brief (zero coworker chat buttons). */
export function HrPerfCompChecksAndBrief({
  checks,
  checksError,
  onRefetchChecks,
  checksFetching,
  briefResult,
  briefPending,
  briefError,
  onRequestBrief,
  locale,
}: {
  checks: readonly HrPerformanceCompCheck[];
  checksError?: unknown;
  onRefetchChecks?: (() => void) | undefined;
  checksFetching?: boolean | undefined;
  briefResult: HrPerformanceCompBriefResult | null;
  briefPending: boolean;
  briefError?: unknown;
  onRequestBrief?: (() => void) | undefined;
  locale: Locale;
}) {
  const t = useTranslations('hrEmployees.appraisal.perfComp');
  const blocked = checks.some((check) => check.severity === 'block');

  return (
    <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3" data-testid="hr-perf-comp-checks">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h4 className="text-sm font-medium text-foreground">{t('checks.title')}</h4>
          <Badge variant="outline">{t('checks.zeroCostBadge')}</Badge>
        </div>
        {onRequestBrief && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={TARGET}
            loading={briefPending}
            disabled={briefPending}
            onClick={onRequestBrief}
            data-testid="hr-perf-comp-brief-btn"
          >
            {briefPending ? t('brief.pending') : t('brief.button')}
          </Button>
        )}
      </div>

      {checksError ? (
        <LoadError
          error={checksError}
          refetch={onRefetchChecks ?? (() => undefined)}
          isFetching={Boolean(checksFetching)}
        />
      ) : checks.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t('checks.empty')}</p>
      ) : (
        <ul className="space-y-2">
          {checks.map((check) => (
            <li
              key={check.code}
              className="min-w-0 space-y-1 rounded-md border border-border bg-card p-2.5 text-xs [overflow-wrap:anywhere]"
              data-testid={`hr-perf-comp-check-${check.code}`}
            >
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant={CHECK_BADGE[check.severity]}>
                  {t(`checks.codes.${check.code}`)}: {t(`checks.severities.${check.severity}`)}
                </Badge>
              </div>
              <p className="text-foreground">{locale === 'vi' ? check.summaryVi : check.summaryEn}</p>
            </li>
          ))}
        </ul>
      )}

      {blocked && (
        <p role="alert" className="text-xs font-medium text-destructive" data-testid="hr-perf-comp-blocked">
          {t('checks.blocked')}
        </p>
      )}

      {briefError ? <ErrorText>{errorMessage(briefError)}</ErrorText> : null}

      {briefResult && (
        <div
          className="space-y-2 rounded-md border border-border bg-card p-3 text-xs [overflow-wrap:anywhere]"
          data-testid="hr-perf-comp-brief-result"
        >
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={briefResult.ai.ok ? 'proposal' : 'outline'}>
              {briefResult.ai.ok ? t('brief.byAi') : t('brief.byRules')}
            </Badge>
            {!briefResult.ai.ok && (
              <span className="text-muted-foreground" data-testid="hr-perf-comp-brief-ai-off">
                {t(`brief.reasons.${briefResult.ai.reason}`)}
              </span>
            )}
          </div>
          <p className="text-foreground">{briefResult.summary}</p>
          {briefResult.highlights.length > 0 && (
            <ul className="list-disc space-y-1 pl-5 text-foreground">
              {briefResult.highlights.map((line, idx) => (
                <li key={`h-${idx}`}>{line}</li>
              ))}
            </ul>
          )}
          {briefResult.nextActions.length > 0 && (
            <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
              {briefResult.nextActions.map((line, idx) => (
                <li key={`a-${idx}`}>{line}</li>
              ))}
            </ul>
          )}
          <p className="text-muted-foreground">{t('brief.humanDecides')}</p>
        </div>
      )}
    </div>
  );
}

function SimulationImpactTable({
  sim,
  stale,
}: {
  sim: HrPerformanceCompSimulateResult;
  stale: boolean;
}) {
  const t = useTranslations('hrEmployees.appraisal.perfComp');
  const f = useFormat();
  const hrMoney = useHrMoney(sim.currency);
  const pack = sim.localizationPack;

  return (
    <div
      className="space-y-3 rounded-lg border border-border bg-card p-3"
      aria-busy={stale}
      data-testid="hr-perf-comp-sim-result"
      data-pack={pack}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-sm font-medium text-foreground">{t('impact.title')}</h4>
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="outline">{pack === 'vn' ? t('impact.packVn') : t('impact.packGlobal')}</Badge>
          {sim.payDeltaPct !== null && (
            <Badge variant="secondary" className="tabular-nums">
              {t('impact.payDeltaPct', { pct: sim.payDeltaPct })}
            </Badge>
          )}
          {sim.requiresStepUpMfa && (
            <Badge variant="warning" data-testid="hr-perf-comp-mfa-badge">
              {t('impact.stepUpBadge')}
            </Badge>
          )}
        </div>
      </div>

      {sim.before.payBasis === 'piece_rate' || sim.after.payBasis === 'piece_rate' ? (
        <p className="text-xs text-muted-foreground">{t('impact.pieceRateNote')}</p>
      ) : (
        <div className="overflow-x-auto">
          <Table className="text-xs tabular-nums">
            <TableHeader>
              <TableRow>
                <TableHead>{t('impact.figure')}</TableHead>
                <TableHead className="text-right">{t('impact.before')}</TableHead>
                <TableHead className="text-right">{t('impact.after')}</TableHead>
                <TableHead className="text-right">{t('impact.delta')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {pack === 'vn'
                ? VN_FIGURES.map((key) => (
                    <TableRow key={key} data-testid={`hr-perf-comp-impact-${key}`}>
                      <TableCell className="whitespace-normal">{t(`impact.vn.${key}`)}</TableCell>
                      <TableCell className="text-right">{hrMoney.format(sim.before[key])}</TableCell>
                      <TableCell className="text-right font-medium text-foreground">
                        {hrMoney.format(sim.after[key])}
                      </TableCell>
                      <TableCell className="text-right text-muted-foreground">
                        {hrMoney.formatSigned(sim.deltas[key])}
                      </TableCell>
                    </TableRow>
                  ))
                : GLOBAL_FIGURES.map((key) => (
                    <TableRow key={key} data-testid={`hr-perf-comp-impact-${key}`}>
                      <TableCell className="whitespace-normal">{t(`impact.global.${key}`)}</TableCell>
                      <TableCell className="text-right">{hrMoney.format(sim.before[key])}</TableCell>
                      <TableCell className="text-right font-medium text-foreground">
                        {hrMoney.format(sim.after[key])}
                      </TableCell>
                      <TableCell className="text-right text-muted-foreground">
                        {hrMoney.formatSigned(sim.deltas[key])}
                      </TableCell>
                    </TableRow>
                  ))}
            </TableBody>
          </Table>
        </div>
      )}

      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground tabular-nums">
        <span>{t('impact.payrollMonth', { month: f.monthYear(`${sim.payrollEffectiveMonth}-15`) })}</span>
        {sim.hasAllowanceChange && (
          <span>
            {t('impact.allowanceSummary', {
              before: hrMoney.format(sim.allowanceMonthlyBefore),
              after: hrMoney.format(sim.allowanceMonthlyAfter),
              delta: hrMoney.formatSigned(sim.allowanceMonthlyDelta),
            })}
          </span>
        )}
        {sim.hasBonusProposal && (
          <span>
            {t('impact.bonusSummary', {
              amount: hrMoney.format(sim.oneTimeBonusAmount),
              month: f.monthYear(`${sim.bonusPeriodMonth}-15`),
            })}
          </span>
        )}
      </div>

      {sim.isMidMonth && (
        <p className="text-xs text-muted-foreground" data-testid="hr-perf-comp-mid-month">
          {t('impact.midMonth', { amount: hrMoney.formatSigned(sim.midMonthProRataDelta) })}
        </p>
      )}
      {sim.lockedPayrollMonths.length > 0 && (
        <Alert variant="destructive" data-testid="hr-perf-comp-locked-months">
          <AlertTitle>{t('impact.lockedTitle')}</AlertTitle>
          <AlertDescription>{t('impact.lockedBody', { months: sim.lockedPayrollMonths.join(', ') })}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}

function ProposedResultCard({
  result,
  employeeName,
  currency,
  entities,
  orgSlug,
  orgName,
  orgTaxCode,
  orgAddress,
  signEnabled,
  employeeOverride,
  onChangeUpdated,
  onBackToList,
}: {
  result: HrPerformanceCompProposeResult;
  employeeName?: string | undefined;
  currency: string;
  entities?: readonly LegalEntity[] | undefined;
  orgSlug?: string | undefined;
  orgName?: string | null | undefined;
  orgTaxCode?: string | null | undefined;
  orgAddress?: string | null | undefined;
  signEnabled: boolean;
  employeeOverride?: HrEmployee | undefined;
  onChangeUpdated: (next: HrJobPayChangeView | null) => void;
  onBackToList: () => void;
}) {
  const t = useTranslations('hrEmployees.appraisal.perfComp');
  const tj = useTranslations('hrEmployees.jobPayChange');
  const f = useFormat();
  const hrMoney = useHrMoney(result.change?.currency ?? currency);
  const cardRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    cardRef.current?.focus?.();
  }, []);

  const needsEmployeeLoad =
    result.change !== null &&
    result.contractAddendumId !== null &&
    signEnabled &&
    employeeOverride === undefined;
  const employeeQ = useQuery({
    ...orpc.hr.payroll.employees.get.queryOptions({ input: { employeeId: result.employeeId } }),
    ...JOB_PAY_ONCE,
    enabled: needsEmployeeLoad,
  });
  const employee = employeeOverride ?? employeeQ.data;
  const resolvedEmployeeName = employeeName ?? employee?.displayName ?? null;
  const employerMeta = resolveEmployerMeta(
    entities,
    result.legalEntityId,
    orgName,
    orgTaxCode,
    orgAddress,
  );
  const payrollHref = buildHrScopedHref(orgSlug, '/hr/payroll');
  const approvalsHref = buildHrScopedHref(orgSlug, '/hr/employees?tab=approvals&section=job_pay_changes');
  const scheduledHref = buildHrScopedHref(orgSlug, '/hr/employees?tab=directory&filter=scheduled_changes');

  return (
    <div
      ref={cardRef}
      tabIndex={-1}
      role="status"
      className="space-y-4 rounded-lg border border-border bg-card p-4 outline-none"
      data-testid="hr-perf-comp-proposed-result"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="text-sm font-semibold text-foreground">{t('result.title')}</h4>
            {result.change && (
              <Badge variant={JOB_PAY_STATUS_BADGE[result.change.status]}>
                {tj(`statuses.${result.change.status}`)}
              </Badge>
            )}
            {result.allowanceChangeCount > 0 && (
              <Badge variant="outline">
                {t('result.allowanceCount', { count: f.number(result.allowanceChangeCount) })}
              </Badge>
            )}
          </div>
          {resolvedEmployeeName && (
            <p className="text-xs font-medium text-muted-foreground [overflow-wrap:anywhere]" data-testid="hr-perf-comp-result-employee">
              {t('result.forEmployee', { name: resolvedEmployeeName })}
            </p>
          )}
        </div>
        <Button type="button" size="sm" variant="ghost" className={TARGET} onClick={onBackToList}>
          {t('result.backToList')}
        </Button>
      </div>

      {result.change && (
        <div className="space-y-3 rounded-md border border-border bg-muted/20 p-3">
          <HrJobPayChangeDetails change={result.change} />
          <HrJobPayChangeActions change={result.change} onChanged={onChangeUpdated} />
          {result.contractAddendumId !== null && (
            employee ? (
              <HrJobPayChangeAddendumHandoff
                employee={employee}
                employer={employerMeta}
                addendumId={result.contractAddendumId}
                status={result.change.status}
                signEnabled={signEnabled}
              />
            ) : employeeQ.error ? (
              <LoadError error={employeeQ.error} refetch={employeeQ.refetch} isFetching={employeeQ.isFetching} />
            ) : needsEmployeeLoad ? (
              <p className="text-xs text-muted-foreground">{t('result.loadingEmployee')}</p>
            ) : null
          )}
        </div>
      )}

      {result.bonusEntry && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/20 p-3 text-xs"
          data-testid="hr-perf-comp-bonus-result"
        >
          <div className="space-y-0.5">
            <div className="font-medium text-foreground">{t('result.bonusTitle')}</div>
            <div className="text-muted-foreground tabular-nums">
              {t('result.bonusMeta', {
                month: f.monthYear(`${result.bonusEntry.periodMonth}-15`),
                amount: hrMoney.format(result.bonusEntry.amount),
              })}
            </div>
          </div>
          <Badge variant={KPI_STATUS_BADGE[result.bonusEntry.status]}>
            {t(`bonusStatuses.${result.bonusEntry.status}`)}
          </Badge>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3 text-xs">
        <a
          href={payrollHref}
          className="inline-flex min-h-11 items-center font-medium text-link underline"
          data-testid="hr-perf-comp-payroll-link"
        >
          {t('result.openPayroll')}
        </a>
        <a
          href={approvalsHref}
          className="inline-flex min-h-11 items-center font-medium text-link underline"
          data-testid="hr-perf-comp-approvals-link"
        >
          {t('result.openApprovals')}
        </a>
        <a
          href={scheduledHref}
          className="inline-flex min-h-11 items-center font-medium text-link underline"
          data-testid="hr-perf-comp-scheduled-link"
        >
          {t('result.openScheduled')}
        </a>
      </div>
    </div>
  );
}

/** Performance-linked compensation review workbench for one appraisal cycle. */
export function HrPerformanceCompWorkbench({
  cycleId,
  cycleTitle,
  entities,
  orgSlug,
  orgName,
  orgTaxCode,
  orgAddress,
  signEnabled = false,
  workbenchOverride,
  simulationOverride,
  briefOverride,
  initialSelectedParticipantId,
  createdOverride,
  employeeOverride,
}: {
  cycleId: string;
  cycleTitle?: string | undefined;
  entities?: readonly LegalEntity[] | undefined;
  orgSlug?: string | undefined;
  orgName?: string | null | undefined;
  orgTaxCode?: string | null | undefined;
  orgAddress?: string | null | undefined;
  signEnabled?: boolean | undefined;
  workbenchOverride?: HrPerformanceCompCycleWorkbenchResult | undefined;
  simulationOverride?: HrPerformanceCompSimulateResult | undefined;
  briefOverride?: HrPerformanceCompBriefResult | undefined;
  initialSelectedParticipantId?: string | undefined;
  createdOverride?: HrPerformanceCompProposeResult | undefined;
  employeeOverride?: HrEmployee | undefined;
}) {
  const t = useTranslations('hrEmployees.appraisal.perfComp');
  const ta = useTranslations('hrEmployees.appraisal');
  const tj = useTranslations('hrEmployees.jobPayChange');
  const te = useTranslations('hrEmployees');
  const ts = useTranslations('hrPayroll.stage8c');
  const f = useFormat();
  const locale: Locale = useLocale() === 'vi' ? 'vi' : 'en';
  const id = useId();

  const [onlyFinalized, setOnlyFinalized] = useState(true);
  const [selectedId, setSelectedId] = useState(initialSelectedParticipantId ?? '');

  // Draft proposal state for selected participant
  const [changeKind, setChangeKind] = useState<PerfCompChangeKind>('raise');
  const [effectiveOn, setEffectiveOn] = useState(() => firstOfNextMonth(vietnamToday()));
  const [meritPct, setMeritPct] = useState('');
  const [targetAmountRaw, setTargetAmountRaw] = useState('');
  const [newJobTitle, setNewJobTitle] = useState('');
  const [bonusAmountRaw, setBonusAmountRaw] = useState('');
  const [bonusPeriodMonth, setBonusPeriodMonth] = useState(() => firstOfNextMonth(vietnamToday()).slice(0, 7));
  const [bonusTitle, setBonusTitle] = useState('');
  const [note, setNote] = useState('');
  const [withAddendum, setWithAddendum] = useState(false);

  // Paired recurring allowance change draft
  const [allowanceChanges, setAllowanceChanges] = useState<HrPerformanceCompAllowanceChange[]>([]);
  const [allowCode, setAllowCode] = useState<HrRecurringAllowanceCode>('lunch');
  const [allowBasis, setAllowBasis] = useState<HrRecurringAllowanceCalcBasis>('flat_monthly');
  const [allowLabel, setAllowLabel] = useState('');
  const [allowAmountRaw, setAllowAmountRaw] = useState('');
  const [allowExemptRaw, setAllowExemptRaw] = useState('');
  const [allowCapDaysRaw, setAllowCapDaysRaw] = useState('');
  const [allowNamedInContract, setAllowNamedInContract] = useState(true);
  const [allowEffectiveTo, setAllowEffectiveTo] = useState('');
  const [allowEditingId, setAllowEditingId] = useState<string | null>(null);
  const [meritPctInvalid, setMeritPctInvalid] = useState(false);
  const [meritBaseRateOverride, setMeritBaseRateOverride] = useState<string | null>(null);
  const [effectiveBasisOverride, setEffectiveBasisOverride] = useState<HrJobPayChangePayBasis | null>(null);

  const [created, setCreated] = useState<HrPerformanceCompProposeResult | null>(createdOverride ?? null);
  const submittedRef = useRef(false);
  const activeParticipantIdRef = useRef<string | null>(null);

  const workbenchQ = useQuery({
    ...orpc.hr.performanceComp.cycleWorkbench.queryOptions({
      input: {
        cycleId,
        onlyFinalized,
        limit: 200,
      },
    }),
    ...JOB_PAY_ONCE,
    enabled: workbenchOverride === undefined && Boolean(cycleId),
  });

  const workbench = workbenchOverride ?? workbenchQ.data;
  const currency = workbench?.currency ?? 'VND';
  const localizationPack = workbench?.localizationPack ?? 'vn';
  const hrMoney = useHrMoney(currency);
  const minorUnits = hrCurrencyMinorUnits(currency);
  const items = workbench?.items ?? [];
  const cycleEntityName = workbench
    ? (entities?.find((row) => row.id === workbench.legalEntityId)?.name ?? null)
    : null;

  const selectedMissingFromList =
    selectedId !== '' && workbench !== undefined && !items.some((row) => row.reviewParticipantId === selectedId);

  const activeParticipant = useMemo(() => {
    if (selectedId) {
      return items.find((row) => row.reviewParticipantId === selectedId) ?? null;
    }
    return items.find((row) => row.stepStatus === 'finalized') ?? items[0] ?? null;
  }, [items, selectedId]);
  activeParticipantIdRef.current = activeParticipant?.reviewParticipantId ?? null;

  // Pin auto-selected participant once loaded so a subsequent refetch with an earlier-sorted
  // finalized employee never silently moves an in-progress draft to someone else.
  useEffect(() => {
    if (selectedId === '' && activeParticipant !== null) {
      setSelectedId(activeParticipant.reviewParticipantId);
    }
  }, [selectedId, activeParticipant]);

  const resetAllowanceEditor = () => {
    setAllowCode('lunch');
    setAllowBasis('flat_monthly');
    setAllowEditingId(null);
    setAllowLabel('');
    setAllowAmountRaw('');
    setAllowExemptRaw('');
    setAllowCapDaysRaw('');
    setAllowNamedInContract(true);
    setAllowEffectiveTo('');
  };

  const clearDraft = (nextParticipant?: HrPerformanceCompWorkbenchItem | null) => {
    const nextMonthDate = firstOfNextMonth(vietnamToday());
    setSelectedId(nextParticipant?.reviewParticipantId ?? '');
    setChangeKind('raise');
    setEffectiveOn(nextMonthDate);
    setMeritPct('');
    setMeritPctInvalid(false);
    setMeritBaseRateOverride(null);
    setEffectiveBasisOverride(null);
    setTargetAmountRaw('');
    setNewJobTitle(nextParticipant?.jobTitle ?? '');
    setBonusAmountRaw('');
    setBonusPeriodMonth(nextMonthDate.slice(0, 7));
    setBonusTitle('');
    setNote('');
    setWithAddendum(false);
    setAllowanceChanges([]);
    resetAllowanceEditor();
    setAskedKey('');
    setCreated(null);
    submittedRef.current = false;
  };

  const activeBasis: HrJobPayChangePayBasis = effectiveBasisOverride ?? activeParticipant?.payBasis ?? 'monthly';
  const currentRate = activeParticipant ? currentRateOf(activeParticipant) : null;
  const effectiveMeritBaseRate = meritBaseRateOverride ?? currentRate;
  // Server `assertCurrencyPrecision` enforces full currency minor units (up to 4 dp for KWD/BHD/CLF) on pay rates;
  // bonus & allowances keep the 2-decimal `zHrStage47BonusAllowanceMoney` cap.
  const targetPrecision = Math.min(minorUnits, 4);
  const normalizedTargetAmount = normalizePositivePayInput(targetAmountRaw, currency, locale);
  const normalizedBonusAmount = normalizePositiveMoneyInput(bonusAmountRaw, currency, locale);

  const handleMeritPctChange = (raw: string, baseOverride?: string | null) => {
    const sanitized = raw.replace(/[^\d.,-]/g, '');
    setMeritPct(sanitized);
    if (sanitized.trim() === '') {
      setMeritPctInvalid(false);
      setMeritBaseRateOverride(null);
      setTargetAmountRaw('');
      return;
    }
    const baseForCalc = baseOverride !== undefined ? baseOverride : effectiveMeritBaseRate;
    const computed = computeMeritTargetAmount(baseForCalc, sanitized, targetPrecision);
    if (computed !== null) {
      setMeritPctInvalid(false);
      setTargetAmountRaw(locale === 'vi' ? computed.replace('.', ',') : computed);
    } else {
      setMeritPctInvalid(true);
      setTargetAmountRaw('');
    }
  };

  const simInput = useMemo<HrPerformanceCompSimulateInput | null>(() => {
    if (!activeParticipant || activeParticipant.stepStatus !== 'finalized') return null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveOn)) return null;
    const input: HrPerformanceCompSimulateInput = {
      reviewParticipantId: activeParticipant.reviewParticipantId,
      changeKind,
      effectiveOn,
    };
    const basis = activeBasis;
    if (normalizedTargetAmount !== null) {
      input.newPayBasis = basis;
      if (basis === 'hourly') input.newHourlyRate = normalizedTargetAmount;
      else if (basis === 'piece_rate') input.newPieceRate = normalizedTargetAmount;
      else input.newBaseWage = normalizedTargetAmount;
    }
    const trimmedTitle = newJobTitle.trim();
    if (changeKind === 'promotion' && trimmedTitle && trimmedTitle !== (activeParticipant.jobTitle ?? '')) {
      input.newJobTitle = trimmedTitle;
    }
    if (allowanceChanges.length > 0) {
      input.allowanceChanges = allowanceChanges;
    }
    if (normalizedBonusAmount !== null) {
      input.kpiBonusAmount = normalizedBonusAmount;
      if (/^\d{4}-(0[1-9]|1[0-2])$/.test(bonusPeriodMonth)) {
        input.bonusPeriodMonth = bonusPeriodMonth;
      }
    }
    const hasDeltaField =
      input.newBaseWage !== undefined ||
      input.newHourlyRate !== undefined ||
      input.newPieceRate !== undefined ||
      input.newJobTitle !== undefined ||
      input.allowanceChanges !== undefined ||
      input.kpiBonusAmount !== undefined;
    return hasDeltaField ? input : null;
  }, [
    activeBasis,
    activeParticipant,
    allowanceChanges,
    bonusPeriodMonth,
    changeKind,
    effectiveOn,
    newJobTitle,
    normalizedBonusAmount,
    normalizedTargetAmount,
  ]);

  const inputKey = simInput === null ? '' : JSON.stringify(simInput);
  const [askedKey, setAskedKey] = useState('');
  useEffect(() => {
    if (inputKey === '') {
      setAskedKey('');
      return;
    }
    const timer = setTimeout(() => setAskedKey(inputKey), PREVIEW_DELAY_MS);
    return () => clearTimeout(timer);
  }, [inputKey]);
  const askedRaw = askedKey === '' ? null : (JSON.parse(askedKey) as HrPerformanceCompSimulateInput);
  const askedMatchesParticipant =
    askedRaw !== null &&
    activeParticipant !== null &&
    askedRaw.reviewParticipantId === activeParticipant.reviewParticipantId;
  const asked = askedMatchesParticipant ? askedRaw : null;
  const settled = inputKey !== '' && askedKey === inputKey && askedMatchesParticipant;
  const liveAsking = asked !== null && created === null && simulationOverride === undefined;

  const fallbackSim: HrPerformanceCompSimulateInput = {
    reviewParticipantId: activeParticipant?.reviewParticipantId ?? cycleId,
    changeKind,
    effectiveOn,
  };

  const simQ = useQuery({
    ...orpc.hr.performanceComp.simulate.queryOptions({ input: asked ?? fallbackSim }),
    ...JOB_PAY_ONCE,
    enabled: liveAsking,
    retry: false,
  });
  const checksQ = useQuery({
    ...orpc.hr.performanceComp.brief.queryOptions({
      input: { ...(asked ?? fallbackSim), lang: locale, checksOnly: true },
    }),
    ...JOB_PAY_ONCE,
    enabled: liveAsking && briefOverride === undefined,
    retry: false,
  });

  const briefMut = useMutation({
    mutationFn: async (key: string) => ({
      key,
      result: await client.hr.performanceComp.brief({
        ...(JSON.parse(key) as HrPerformanceCompSimulateInput),
        lang: locale,
        checksOnly: false,
      }),
    }),
  });

  const proposeMut = useMutation({
    mutationFn: (payload: HrPerformanceCompProposeInput) => client.hr.performanceComp.propose(payload),
    onSuccess: async (res) => {
      if (res.reviewParticipantId === activeParticipantIdRef.current) {
        setCreated(res);
      }
      await refreshJobPayChanges();
    },
    onError: () => {
      submittedRef.current = false;
    },
  });

  const resetDraftForParticipant = (participant: HrPerformanceCompWorkbenchItem) => {
    if (proposeMut.isPending) return;
    proposeMut.reset();
    briefMut.reset();
    clearDraft(participant);
  };

  const hasValidBonusMonth = /^\d{4}-(0[1-9]|1[0-2])$/.test(bonusPeriodMonth);
  const bonusMonthInvalid = normalizedBonusAmount !== null && !hasValidBonusMonth;
  const payrollBoundary = resolvePerfCompPayrollBoundary(effectiveOn);
  const visibleAllowances = activeParticipant
    ? filterActiveAllowancesForBoundary(activeParticipant.activeAllowances, payrollBoundary)
    : [];
  const stagedDateConflict = stagedHasBoundaryConflict(allowanceChanges, payrollBoundary);
  const hasTitleChange =
    changeKind === 'promotion' &&
    newJobTitle.trim() !== '' &&
    newJobTitle.trim() !== (activeParticipant?.jobTitle ?? '');

  const sim = simulationOverride ?? (liveAsking ? simQ.data : undefined);
  const activeBrief = briefOverride ?? (briefMut.data?.key === inputKey ? briefMut.data.result : null);
  const checks: readonly HrPerformanceCompCheck[] =
    briefOverride?.checks ?? (liveAsking ? (checksQ.data?.checks ?? []) : []);
  const blocked = checks.some((check) => check.severity === 'block');
  const basisMismatch =
    sim !== undefined &&
    normalizedTargetAmount !== null &&
    activeBasis !== sim.before.payBasis;
  const termMismatch =
    sim !== undefined &&
    (basisMismatch ||
      (meritPct.trim() !== '' &&
        hasEffectiveTermMismatch(activeBasis, effectiveMeritBaseRate, sim.before)));
  const hasLifecycleChange = sim !== undefined
    ? sim.hasPayChange || sim.hasAllowanceChange || hasTitleChange
    : normalizedTargetAmount !== null ||
      allowanceChanges.length > 0 ||
      hasTitleChange;
  const addendumAllowed = (sim === undefined || perfCompAddendumCanState(sim)) && hasLifecycleChange;
  const effectiveAddendum = withAddendum && addendumAllowed;

  const allowAmountNorm = normalizePositiveMoneyInput(allowAmountRaw, currency, locale);
  const allowAmountInvalid = allowAmountRaw.trim() !== '' && allowAmountNorm === null;
  const stagedCandidate = buildStagedAllowanceUpsert({
    allowanceId: allowEditingId,
    code: allowCode,
    label: allowLabel,
    amountRaw: allowAmountRaw,
    exemptRaw: allowExemptRaw,
    namedInContract: allowNamedInContract,
    calcBasis: allowBasis,
    capDaysRaw: allowCapDaysRaw,
    payrollBoundary,
    effectiveTo: allowEffectiveTo,
    currency,
    localizationPack,
    locale,
    defaultLabel: ts(`allowanceCodes.${allowCode}`),
  });
  const allowExemptInvalid =
    localizationPack === 'vn' && allowExemptRaw.trim() !== '' && !stagedCandidate.ok && stagedCandidate.error === 'exempt';
  const allowCapDaysInvalid =
    allowBasis === 'per_worked_day' && allowCapDaysRaw.trim() !== '' && !stagedCandidate.ok && stagedCandidate.error === 'capDays';
  const allowDateRangeInvalid = !stagedCandidate.ok && stagedCandidate.error === 'dateRange';

  const handleAddAllowanceUpsert = () => {
    if (!stagedCandidate.ok) return;
    setAllowanceChanges((prev) => mergeStagedAllowanceChange(prev, stagedCandidate.item));
    resetAllowanceEditor();
  };

  const handlePropose = () => {
    if (
      !simInput ||
      !sim ||
      blocked ||
      termMismatch ||
      stagedDateConflict ||
      meritPctInvalid ||
      bonusMonthInvalid ||
      submittedRef.current ||
      proposeMut.isPending
    ) {
      return;
    }
    submittedRef.current = true;
    const payload: HrPerformanceCompProposeInput = {
      ...simInput,
      ...(bonusTitle.trim() && normalizedBonusAmount !== null ? { bonusTitle: bonusTitle.trim() } : {}),
      ...(note.trim() ? { note: note.trim() } : {}),
      ...(effectiveAddendum ? { createAddendumDraft: true } : {}),
    };
    proposeMut.mutate(payload);
  };

  const hasScopedBudget = created !== null || sim !== undefined;
  const budgetSummaryForBar = hasScopedBudget ? null : (workbench?.budgetSummary ?? null);
  const budgetForBar = created !== null ? created.budgetImpact : sim !== undefined ? sim.budgetImpact : null;
  const targetAmountInvalid = targetAmountRaw.trim() !== '' && normalizedTargetAmount === null;
  const bonusAmountInvalid = bonusAmountRaw.trim() !== '' && normalizedBonusAmount === null;
  const canPropose =
    simInput !== null &&
    sim !== undefined &&
    (simulationOverride !== undefined || settled) &&
    (briefOverride !== undefined || (!checksQ.error && !checksQ.isPending)) &&
    !blocked &&
    !termMismatch &&
    !stagedDateConflict &&
    !meritPctInvalid &&
    !targetAmountInvalid &&
    !bonusAmountInvalid &&
    !bonusMonthInvalid &&
    !proposeMut.isPending;

  return (
    <section
      id="hr-perf-comp-workbench"
      tabIndex={-1}
      className="space-y-4 rounded-lg border border-border bg-muted/10 p-4 outline-none"
      aria-label={t('title')}
      data-testid="hr-perf-comp-workbench"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="text-base font-semibold text-foreground">{t('title')}</h4>
            {workbench && (
              <Badge variant="outline">
                {workbench.localizationPack === 'vn' ? t('impact.packVn') : t('impact.packGlobal')}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {cycleTitle ? t('subtitleWithCycle', { cycle: cycleTitle }) : t('subtitle')}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {cycleEntityName && (
            <Badge variant="outline" data-testid="hr-perf-comp-entity-badge">
              {t('legalEntityLabel', { name: cycleEntityName })}
            </Badge>
          )}
          <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-muted-foreground">
            <Checkbox
              checked={onlyFinalized}
              disabled={proposeMut.isPending}
              onCheckedChange={(checked) => {
                if (proposeMut.isPending) return;
                proposeMut.reset();
                briefMut.reset();
                setOnlyFinalized(Boolean(checked));
                clearDraft(null);
              }}
              data-testid="hr-perf-comp-only-finalized"
            />
            {t('onlyFinalized')}
          </label>
        </div>
      </div>

      {workbenchOverride === undefined && workbenchQ.isPending ? (
        <TableSkeleton columns={4} rows={3} />
      ) : workbenchQ.error ? (
        <LoadError error={workbenchQ.error} refetch={workbenchQ.refetch} isFetching={workbenchQ.isFetching} />
      ) : !workbench ? null : (
        <>
          <HrPerfCompBudgetBar
            budgetSummary={budgetSummaryForBar}
            budgetImpact={budgetForBar}
            currency={workbench.currency}
          />

          {items.length === 0 ? (
            <p className="rounded-md border border-dashed border-border p-4 text-sm text-muted-foreground" data-testid="hr-perf-comp-empty">
              {t('empty')}
            </p>
          ) : (
            <div className="grid gap-4 lg:grid-cols-12">
              <div className="min-w-0 space-y-2 lg:col-span-5" data-testid="hr-perf-comp-participants">
                <h5 className="text-xs font-medium text-muted-foreground">
                  {t('participantsHeading', { count: f.number(items.length) })}
                </h5>
                <ul className="space-y-2">
                  {items.map((item) => {
                    const selected = activeParticipant?.reviewParticipantId === item.reviewParticipantId;
                    const rate = currentRateOf(item);
                    const finalized = item.stepStatus === 'finalized';
                    return (
                      <li key={item.reviewParticipantId} data-testid={`hr-perf-comp-item-${item.reviewParticipantId}`}>
                        <button
                          type="button"
                          aria-pressed={selected}
                          disabled={proposeMut.isPending}
                          onClick={() => resetDraftForParticipant(item)}
                          className={`flex min-h-11 w-full min-w-0 flex-col gap-2 rounded-lg border p-3 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-60 ${
                            selected ? 'border-primary bg-primary/5' : 'border-border bg-card hover:bg-muted/30'
                          }`}
                        >
                          <div className="flex w-full flex-wrap items-start justify-between gap-2">
                            <div className="min-w-0">
                              <div className="font-medium text-foreground [overflow-wrap:anywhere]">
                                {item.employeeName}
                              </div>
                              <div className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                                {[item.jobTitle, item.departmentName].filter(Boolean).join(' / ') || t('noRole')}
                              </div>
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5">
                              {item.finalRatingBand ? (
                                <Badge variant={BAND_BADGE[item.finalRatingBand]}>
                                  {ta(`ratingBand.${item.finalRatingBand}`)}
                                </Badge>
                              ) : (
                                <Badge variant="outline">{ta(`step.${item.stepStatus}`)}</Badge>
                              )}
                              {item.finalOutcome && (
                                <Badge variant="outline">{ta(`finalOutcome.${item.finalOutcome as HrReviewFinalOutcome}`)}</Badge>
                              )}
                            </div>
                          </div>

                          <div className="grid w-full grid-cols-2 gap-2 text-xs tabular-nums">
                            <div className="min-w-0">
                              <span className="block text-muted-foreground">{t('okrAvgLabel')}</span>
                              <span className="font-medium text-foreground">
                                {item.okrAvgProgressPct !== null
                                  ? `${item.okrAvgProgressPct}% (${f.number(item.okrCount)})`
                                  : t('okrNone')}
                              </span>
                            </div>
                            <div className="min-w-0">
                              <span className="block text-muted-foreground">{t('currentPayLabel')}</span>
                              <span className="font-medium text-foreground [overflow-wrap:anywhere]">
                                {rate !== null ? hrMoney.format(rate, item.currency) : t('noPay')}
                              </span>
                            </div>
                          </div>

                          <div className="flex w-full flex-wrap items-center gap-1.5 text-xs">
                            <span className="text-muted-foreground tabular-nums">
                              {t('allowanceMonthlyLabel', {
                                amount: hrMoney.format(item.activeAllowanceMonthlyTotal, item.currency),
                                count: f.number(item.activeAllowances.length),
                              })}
                            </span>
                            {!finalized && <Badge variant="warning">{t('notFinalizedBadge')}</Badge>}
                            {item.linkedChange && (
                              <Badge variant={JOB_PAY_STATUS_BADGE[item.linkedChange.status]}>
                                {t('linkedChangeBadge', { status: tj(`statuses.${item.linkedChange.status}`) })}
                              </Badge>
                            )}
                            {item.linkedChange?.addendumEsignStatus && (
                              <Badge variant="outline">
                                {t('linkedEsignBadge', {
                                  status: isEsignStatusKey(item.linkedChange.addendumEsignStatus)
                                    ? t(`esignStatuses.${item.linkedChange.addendumEsignStatus}`)
                                    : item.linkedChange.addendumEsignStatus,
                                })}
                              </Badge>
                            )}
                            {item.linkedBonus && (
                              <Badge variant={KPI_STATUS_BADGE[item.linkedBonus.status]}>
                                {t('linkedBonusBadge', { amount: hrMoney.format(item.linkedBonus.amount, item.currency) })}
                              </Badge>
                            )}
                          </div>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>

              <div className="min-w-0 space-y-4 lg:col-span-7">
                {created !== null ? (
                  <ProposedResultCard
                    result={created}
                    employeeName={items.find((row) => row.reviewParticipantId === created.reviewParticipantId)?.employeeName}
                    currency={workbench.currency}
                    entities={entities}
                    orgSlug={orgSlug}
                    orgName={orgName}
                    orgTaxCode={orgTaxCode}
                    orgAddress={orgAddress}
                    signEnabled={signEnabled}
                    employeeOverride={employeeOverride}
                    onChangeUpdated={(next) => {
                      setCreated((cur) => {
                        if (!cur) return cur;
                        if (next !== null) return { ...cur, change: next };
                        return cur.change ? { ...cur, change: { ...cur.change, status: 'applied' } } : cur;
                      });
                    }}
                    onBackToList={() => {
                      proposeMut.reset();
                      briefMut.reset();
                      setCreated(null);
                      submittedRef.current = false;
                    }}
                  />
                ) : selectedMissingFromList ? (
                  <Alert data-testid="hr-perf-comp-participant-not-found">
                    <AlertTitle>{t('participantNotFoundTitle')}</AlertTitle>
                    <AlertDescription>{t('participantNotFoundHint')}</AlertDescription>
                  </Alert>
                ) : !activeParticipant ? null : (
                  <Card className="space-y-4 p-4" data-testid="hr-perf-comp-simulator">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0">
                        <h5 className="text-sm font-semibold text-foreground [overflow-wrap:anywhere]">
                          {t('simulatorTitle', { name: activeParticipant.employeeName })}
                        </h5>
                        <p className="text-xs text-muted-foreground tabular-nums">
                          {t('simulatorCurrentSummary', {
                            base: currentRate !== null ? hrMoney.format(currentRate, activeParticipant.currency) : t('noPay'),
                            allowances: hrMoney.format(activeParticipant.activeAllowanceMonthlyTotal, activeParticipant.currency),
                          })}
                        </p>
                      </div>
                      {activeParticipant.finalRatingBand && (
                        <Badge variant={BAND_BADGE[activeParticipant.finalRatingBand]}>
                          {ta(`ratingBand.${activeParticipant.finalRatingBand}`)}
                        </Badge>
                      )}
                    </div>

                    {activeParticipant.stepStatus !== 'finalized' && (
                      <Alert data-testid="hr-perf-comp-not-finalized-alert">
                        <AlertTitle>{t('notFinalizedTitle')}</AlertTitle>
                        <AlertDescription>{t('notFinalizedHint')}</AlertDescription>
                      </Alert>
                    )}

                    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                      <div className="space-y-1">
                        <Label htmlFor={`${id}-kind`}>{t('fields.kind')}</Label>
                        <NativeSelect
                          id={`${id}-kind`}
                          className={SELECT_TARGET}
                          value={changeKind}
                          onChange={(ev) => setChangeKind(ev.target.value as PerfCompChangeKind)}
                          data-testid="hr-perf-comp-kind"
                        >
                          {PERF_COMP_KINDS.map((kind) => (
                            <NativeSelectOption key={kind} value={kind}>
                              {t(`kinds.${kind}`)}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      </div>

                      <div className="space-y-1">
                        <Label htmlFor={`${id}-effective`}>{t('fields.effectiveOn')}</Label>
                        <DateInput
                          id={`${id}-effective`}
                          className={TARGET}
                          value={effectiveOn}
                          onChange={(next) => setEffectiveOn(next)}
                          data-testid="hr-perf-comp-effective-on"
                        />
                      </div>

                      <div className="space-y-1">
                        <Label htmlFor={`${id}-merit-pct`}>{t('fields.meritPct')}</Label>
                        <Input
                          id={`${id}-merit-pct`}
                          className={`${TARGET} tabular-nums`}
                          inputMode="decimal"
                          placeholder={t('fields.meritPctPlaceholder')}
                          value={meritPct}
                          aria-invalid={meritPctInvalid || undefined}
                          onChange={(ev) => handleMeritPctChange(ev.target.value)}
                          data-testid="hr-perf-comp-merit-pct"
                        />
                        {meritPctInvalid && <ErrorText>{t('fields.invalidMeritPct')}</ErrorText>}
                      </div>
                    </div>

                    <div className="grid gap-3 sm:grid-cols-2">
                      <div className="space-y-1">
                        <Label htmlFor={`${id}-target-amount`}>
                          {t('fields.targetPay', {
                            basis: te(`payBases.${activeBasis}`),
                            currency: activeParticipant.currency,
                          })}
                        </Label>
                        <Input
                          id={`${id}-target-amount`}
                          className={`${TARGET} tabular-nums`}
                          inputMode="decimal"
                          value={targetAmountRaw}
                          aria-invalid={targetAmountInvalid || undefined}
                          onChange={(ev) => {
                            setMeritPct('');
                            setMeritPctInvalid(false);
                            setMeritBaseRateOverride(null);
                            setTargetAmountRaw(sanitizeHrMoneyInput(ev.target.value));
                          }}
                          data-testid="hr-perf-comp-target-amount"
                        />
                        {targetAmountInvalid && <ErrorText>{t('fields.invalidAmount')}</ErrorText>}
                      </div>

                      {changeKind === 'promotion' && (
                        <div className="space-y-1">
                          <Label htmlFor={`${id}-title`}>{t('fields.newJobTitle')}</Label>
                          <Input
                            id={`${id}-title`}
                            className={TARGET}
                            maxLength={160}
                            value={newJobTitle}
                            onChange={(ev) => setNewJobTitle(ev.target.value)}
                            data-testid="hr-perf-comp-job-title"
                          />
                        </div>
                      )}
                    </div>

                    {termMismatch && sim && (
                      <Alert variant="destructive" data-testid="hr-perf-comp-term-mismatch">
                        <AlertTitle>{t('termMismatchTitle')}</AlertTitle>
                        <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                          <span>
                            {t('termMismatchBody', {
                              rate: hrMoney.format(snapshotRateOf(sim.before) ?? '0', sim.currency),
                              date: effectiveOn,
                            })}
                          </span>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className={TARGET}
                            onClick={() => {
                              const nextBase = snapshotRateOf(sim.before);
                              setEffectiveBasisOverride(sim.before.payBasis);
                              setMeritBaseRateOverride(nextBase);
                              if (meritPct.trim() !== '') {
                                handleMeritPctChange(meritPct, nextBase);
                              } else {
                                setTargetAmountRaw('');
                              }
                            }}
                            data-testid="hr-perf-comp-recompute-merit"
                          >
                            {t('termMismatchRecompute')}
                          </Button>
                        </AlertDescription>
                      </Alert>
                    )}

                    {/* Allowance changes editor */}
                    <div className="space-y-2 rounded-md border border-border bg-muted/20 p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h6 className="text-xs font-medium text-foreground">{t('allowances.title')}</h6>
                        <span className="text-xs text-muted-foreground tabular-nums">
                          {t('allowances.currentCount', { count: f.number(visibleAllowances.length) })}
                        </span>
                      </div>

                      {visibleAllowances.length > 0 && (
                        <ul className="space-y-1.5 text-xs" data-testid="hr-perf-comp-active-allowances">
                          {visibleAllowances.map((a) => (
                            <li
                              key={a.id}
                              className="flex flex-wrap items-center justify-between gap-2 rounded border border-border bg-card px-2.5 py-1.5"
                            >
                              <div className="min-w-0 [overflow-wrap:anywhere]">
                                <span className="font-medium text-foreground">{a.label}</span>
                                <span className="ml-2 text-muted-foreground tabular-nums">
                                  {hrMoney.format(a.amount, activeParticipant.currency)}
                                  {a.calcBasis === 'per_worked_day' ? ` ${t('allowances.perDay')}` : ` ${t('allowances.perMonth')}`}
                                </span>
                                {(a.effectiveFrom || a.effectiveTo) && (
                                  <span className="ml-2 text-muted-foreground tabular-nums">
                                    {t('allowances.dateRange', {
                                      from: a.effectiveFrom ?? '-',
                                      to: a.effectiveTo ?? t('allowances.openEnded'),
                                    })}
                                  </span>
                                )}
                              </div>
                              <div className="flex flex-wrap gap-1">
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  className={TARGET}
                                  onClick={() => {
                                    setAllowEditingId(a.id);
                                    setAllowCode(a.code);
                                    setAllowBasis(a.calcBasis);
                                    setAllowLabel(a.label);
                                    setAllowAmountRaw(formatAllowanceAmountForEdit(a.amount, locale, activeParticipant.currency));
                                    setAllowExemptRaw(formatAllowanceAmountForEdit(a.taxExemptAmount, locale, activeParticipant.currency));
                                    setAllowCapDaysRaw(a.prorateCapDays ?? '');
                                    setAllowNamedInContract(a.namedInContract);
                                    setAllowEffectiveTo(a.effectiveTo ?? '');
                                  }}
                                >
                                  {t('allowances.editBtn')}
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  className={TARGET}
                                  onClick={() =>
                                    setAllowanceChanges((prev) =>
                                      mergeStagedAllowanceChange(prev, {
                                        op: 'deactivate',
                                        allowanceId: a.id,
                                        code: a.code,
                                      }),
                                    )
                                  }
                                >
                                  {t('allowances.endBtn')}
                                </Button>
                              </div>
                            </li>
                          ))}
                        </ul>
                      )}

                      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
                        <div className="space-y-1">
                          <Label htmlFor={`${id}-allow-code`} className="text-xs">{t('allowances.code')}</Label>
                          <NativeSelect
                            id={`${id}-allow-code`}
                            className={SELECT_TARGET}
                            value={allowCode}
                            onChange={(ev) => {
                              setAllowCode(ev.target.value as HrRecurringAllowanceCode);
                              setAllowEditingId(null);
                              setAllowNamedInContract(true);
                              setAllowEffectiveTo('');
                            }}
                          >
                            {HR_RECURRING_ALLOWANCE_CODES.map((code) => (
                              <NativeSelectOption key={code} value={code}>
                                {ts(`allowanceCodes.${code}`)}
                              </NativeSelectOption>
                            ))}
                          </NativeSelect>
                        </div>
                        <div className="space-y-1">
                          <Label htmlFor={`${id}-allow-basis`} className="text-xs">{t('allowances.basis')}</Label>
                          <NativeSelect
                            id={`${id}-allow-basis`}
                            className={SELECT_TARGET}
                            value={allowBasis}
                            onChange={(ev) => setAllowBasis(ev.target.value as HrRecurringAllowanceCalcBasis)}
                          >
                            {HR_RECURRING_ALLOWANCE_CALC_BASES.map((basis) => (
                              <NativeSelectOption key={basis} value={basis}>
                                {ts(`allowanceCalcBases.${basis}`)}
                              </NativeSelectOption>
                            ))}
                          </NativeSelect>
                        </div>
                        <div className="space-y-1">
                          <Label htmlFor={`${id}-allow-label`} className="text-xs">{t('allowances.label')}</Label>
                          <Input
                            id={`${id}-allow-label`}
                            className={TARGET}
                            maxLength={120}
                            value={allowLabel}
                            onChange={(ev) => setAllowLabel(ev.target.value)}
                          />
                        </div>
                        <div className="space-y-1">
                          <Label htmlFor={`${id}-allow-amt`} className="text-xs">{t('allowances.amount', { currency: activeParticipant.currency })}</Label>
                          <Input
                            id={`${id}-allow-amt`}
                            className={`${TARGET} tabular-nums`}
                            inputMode="decimal"
                            value={allowAmountRaw}
                            aria-invalid={allowAmountInvalid || undefined}
                            aria-describedby={allowAmountInvalid ? `${id}-allow-amt-err` : undefined}
                            onChange={(ev) => setAllowAmountRaw(sanitizeHrMoneyInput(ev.target.value))}
                            data-testid="hr-perf-comp-allow-amount"
                          />
                        </div>
                      </div>

                      <div className="flex flex-wrap items-end justify-between gap-2">
                        <div className="flex flex-wrap items-end gap-2">
                          {localizationPack === 'vn' && (
                            <div className="w-40 space-y-1">
                              <Label htmlFor={`${id}-allow-exempt`} className="text-xs">{t('allowances.exempt')}</Label>
                              <Input
                                id={`${id}-allow-exempt`}
                                className={`${TARGET} tabular-nums`}
                                inputMode="decimal"
                                value={allowExemptRaw}
                                aria-invalid={allowExemptInvalid || undefined}
                                onChange={(ev) => setAllowExemptRaw(sanitizeHrMoneyInput(ev.target.value))}
                              />
                            </div>
                          )}
                          {allowBasis === 'per_worked_day' && (
                            <div className="w-32 space-y-1">
                              <Label htmlFor={`${id}-allow-cap`} className="text-xs">{t('allowances.capDays')}</Label>
                              <Input
                                id={`${id}-allow-cap`}
                                className={`${TARGET} tabular-nums`}
                                inputMode="decimal"
                                value={allowCapDaysRaw}
                                aria-invalid={allowCapDaysInvalid || undefined}
                                onChange={(ev) => setAllowCapDaysRaw(sanitizeHrMoneyInput(ev.target.value))}
                              />
                            </div>
                          )}
                          <div className="w-36 space-y-1">
                            <Label htmlFor={`${id}-allow-eff-to`} className="text-xs">{t('allowances.effectiveTo')}</Label>
                            <Input
                              id={`${id}-allow-eff-to`}
                              type="date"
                              className={TARGET}
                              value={allowEffectiveTo}
                              aria-invalid={allowDateRangeInvalid || undefined}
                              onChange={(ev) => setAllowEffectiveTo(ev.target.value)}
                            />
                          </div>
                          <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs">
                            <Checkbox
                              checked={allowNamedInContract}
                              onCheckedChange={(checked) => setAllowNamedInContract(Boolean(checked))}
                              data-testid="hr-perf-comp-allow-in-contract"
                            />
                            <span>{t('allowances.namedInContract')}</span>
                          </label>
                        </div>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className={TARGET}
                          disabled={!allowAmountNorm || !stagedCandidate.ok || allowanceChanges.length >= 20}
                          onClick={handleAddAllowanceUpsert}
                          data-testid="hr-perf-comp-add-allowance"
                        >
                          {allowEditingId ? t('allowances.updateStageBtn') : t('allowances.addStageBtn')}
                        </Button>
                      </div>
                      {allowAmountInvalid && (
                        <ErrorText id={`${id}-allow-amt-err`}>{t('fields.invalidAmount')}</ErrorText>
                      )}
                      {allowExemptInvalid && <ErrorText>{t('allowances.invalidExempt')}</ErrorText>}
                      {allowCapDaysInvalid && <ErrorText>{t('allowances.invalidCapDays')}</ErrorText>}
                      {allowDateRangeInvalid && <ErrorText>{t('allowances.invalidDateRange')}</ErrorText>}
                      {stagedDateConflict && payrollBoundary && (
                        <ErrorText>{t('allowances.stagedBoundaryConflict', { date: payrollBoundary })}</ErrorText>
                      )}

                      {allowanceChanges.length > 0 && (
                        <ul className="space-y-1 text-xs" data-testid="hr-perf-comp-staged-allowances">
                          {allowanceChanges.map((ch, idx) => (
                            <li key={`${ch.op}-${ch.code}-${idx}`} className="flex flex-wrap items-center justify-between gap-2 rounded bg-card px-2.5 py-1.5">
                              <span className="flex flex-wrap items-center gap-1.5">
                                {ch.op === 'deactivate' ? (
                                  t('allowances.stagedDeactivate', { code: ts(`allowanceCodes.${ch.code}`) })
                                ) : (
                                  <>
                                    <span>
                                      {t('allowances.stagedUpsert', {
                                        label: ch.label,
                                        amount: hrMoney.format(ch.amount, activeParticipant.currency),
                                      })}
                                    </span>
                                    {ch.taxExemptAmount && (
                                      <Badge variant="outline">
                                        {t('allowances.stagedExempt', {
                                          amount: hrMoney.format(ch.taxExemptAmount, activeParticipant.currency),
                                        })}
                                      </Badge>
                                    )}
                                    {ch.prorateCapDays && (
                                      <Badge variant="outline">
                                        {t('allowances.stagedCapDays', { days: ch.prorateCapDays })}
                                      </Badge>
                                    )}
                                    {!ch.namedInContract && (
                                      <Badge variant="outline">{t('allowances.notInContractTag')}</Badge>
                                    )}
                                    {ch.effectiveTo && (
                                      <Badge variant="outline">
                                        {t('allowances.stagedUntil', { date: ch.effectiveTo })}
                                      </Badge>
                                    )}
                                  </>
                                )}
                              </span>
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                className={TARGET}
                                onClick={() => setAllowanceChanges((prev) => prev.filter((_, i) => i !== idx))}
                              >
                                {t('allowances.removeBtn')}
                              </Button>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>

                    {/* Optional 1-time KPI Bonus */}
                    <div className="grid gap-3 sm:grid-cols-3">
                      <div className="space-y-1">
                        <Label htmlFor={`${id}-bonus-amt`}>{t('fields.bonusAmount', { currency: activeParticipant.currency })}</Label>
                        <Input
                          id={`${id}-bonus-amt`}
                          className={`${TARGET} tabular-nums`}
                          inputMode="decimal"
                          value={bonusAmountRaw}
                          aria-invalid={bonusAmountInvalid || undefined}
                          onChange={(ev) => setBonusAmountRaw(sanitizeHrMoneyInput(ev.target.value))}
                          data-testid="hr-perf-comp-bonus-amount"
                        />
                        {bonusAmountInvalid && <ErrorText>{t('fields.invalidAmount')}</ErrorText>}
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor={`${id}-bonus-month`}>{t('fields.bonusMonth')}</Label>
                        <Input
                          id={`${id}-bonus-month`}
                          type="month"
                          className={TARGET}
                          value={bonusPeriodMonth}
                          aria-invalid={bonusMonthInvalid || undefined}
                          onChange={(ev) => setBonusPeriodMonth(ev.target.value)}
                          data-testid="hr-perf-comp-bonus-month"
                        />
                        {bonusMonthInvalid && <ErrorText>{t('fields.invalidBonusMonth')}</ErrorText>}
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor={`${id}-bonus-title`}>{t('fields.bonusTitle')}</Label>
                        <Input
                          id={`${id}-bonus-title`}
                          className={TARGET}
                          maxLength={200}
                          value={bonusTitle}
                          onChange={(ev) => setBonusTitle(ev.target.value)}
                          data-testid="hr-perf-comp-bonus-title"
                        />
                      </div>
                    </div>

                    <div className="grid gap-3 sm:grid-cols-2">
                      <div className="space-y-1">
                        <Label htmlFor={`${id}-note`}>{t('fields.note')}</Label>
                        <Input
                          id={`${id}-note`}
                          className={TARGET}
                          maxLength={1000}
                          value={note}
                          onChange={(ev) => setNote(ev.target.value)}
                          data-testid="hr-perf-comp-note"
                        />
                      </div>
                      <label className="flex min-h-11 cursor-pointer items-center gap-2 self-end text-xs">
                        <Checkbox
                          checked={effectiveAddendum}
                          disabled={!addendumAllowed}
                          onCheckedChange={(checked) => setWithAddendum(Boolean(checked))}
                          data-testid="hr-perf-comp-addendum-check"
                        />
                        <span>{signEnabled ? t('fields.withAddendumSign') : t('fields.withAddendum')}</span>
                      </label>
                    </div>
                    {sim !== undefined && !perfCompAddendumCanState(sim) && (
                      <p className="text-xs text-muted-foreground" data-testid="hr-perf-comp-addendum-vnd-note">
                        {t('fields.addendumMonthlyVndOnly')}
                      </p>
                    )}
                    {sim !== undefined && perfCompAddendumCanState(sim) && !hasLifecycleChange && (
                      <p className="text-xs text-muted-foreground" data-testid="hr-perf-comp-addendum-lifecycle-note">
                        {t('fields.addendumNeedsLifecycleChange')}
                      </p>
                    )}

                    {/* Simulation Result */}
                    {simInput === null && simulationOverride === undefined ? (
                      <p className="rounded-md border border-dashed border-border p-3 text-xs text-muted-foreground" data-testid="hr-perf-comp-nothing-yet">
                        {t('nothingYet')}
                      </p>
                    ) : simQ.error && settled && simulationOverride === undefined ? (
                      <LoadError error={simQ.error} refetch={simQ.refetch} isFetching={simQ.isFetching} />
                    ) : sim ? (
                      <SimulationImpactTable sim={sim} stale={simulationOverride === undefined && !settled} />
                    ) : (
                      <TableSkeleton columns={4} rows={4} />
                    )}

                    {/* Ly 4-Check Strip + Optional Metered Brief */}
                    {(sim !== undefined || briefOverride !== undefined || (liveAsking && settled)) && (
                      <HrPerfCompChecksAndBrief
                        checks={checks}
                        checksError={checksQ.error}
                        onRefetchChecks={() => void checksQ.refetch()}
                        checksFetching={checksQ.isFetching}
                        briefResult={activeBrief}
                        briefPending={briefMut.isPending}
                        briefError={briefMut.error}
                        onRequestBrief={
                          simInput !== null
                            ? () => briefMut.mutate(inputKey)
                            : undefined
                        }
                        locale={locale}
                      />
                    )}

                    {proposeMut.error && <ErrorText>{errorMessage(proposeMut.error)}</ErrorText>}

                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
                      <p className="text-xs text-muted-foreground">{t('proposeDisclaimer')}</p>
                      <Button
                        type="button"
                        className={TARGET}
                        loading={proposeMut.isPending}
                        disabled={!canPropose}
                        onClick={handlePropose}
                        data-testid="hr-perf-comp-propose-btn"
                      >
                        {t('proposeBtn')}
                      </Button>
                    </div>
                  </Card>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}
