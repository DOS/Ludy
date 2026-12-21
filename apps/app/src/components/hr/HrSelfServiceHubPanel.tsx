// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 28B (S28B-2, #8930): Unified /hr/my Self-Service Hub UI panel with Action Readiness
// checklist, MoM payslip variance + anonymized Ly explainer, annual 03/TNCN & 08/UQ-QTT-TNCN
// summary, and presence-only onboarding/profile readiness.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  vietnamToday,
  type HrPitAuthorizationStatus,
  type HrPitEligibilityStatus,
  type HrSelfHubActionSeverity,
  type HrSelfHubAiMode,
  type HrSelfHubAiStatusResult,
  type HrSelfHubReadResult,
  type HrSelfPayslipComponents,
  type HrSelfPayslipVarianceDeltas,
  type HrSelfPayslipVarianceExplainResult,
  type HrSelfVarianceDirection,
} from '@ludy/kernel-contract';
import { money, toMoney } from '@ludy/l10n-vn';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { ErrorText, LoadError } from '../ui.tsx';
import { FORMAT_LOCALE, type Locale } from '../../i18n/locale.ts';
import { useFormat } from '../../i18n/provider.tsx';
import { client, errorMessage, orpc } from '../../lib/api.ts';
import { PHONE_TARGET } from '../../lib/touch-target.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const PHONE_SELECT = 'min-h-11 [&_select]:min-h-11';
const NUM = 'text-right tabular-nums';
const VARIANCE_STACKED_TABLE_CLASS =
  'min-w-0 [&_td]:whitespace-normal ' +
  'max-sm:[&_thead]:hidden max-sm:[&_tbody]:block max-sm:[&_tbody]:divide-y max-sm:[&_tbody]:divide-border/70 ' +
  'max-sm:[&_tr]:block max-sm:[&_tr]:py-2 max-sm:[&_tbody_tr:last-child]:border-b-0 ' +
  'max-sm:[&_td]:flex max-sm:[&_td]:items-baseline max-sm:[&_td]:justify-between max-sm:[&_td]:gap-2 max-sm:[&_td]:px-0 max-sm:[&_td]:py-0.5 max-sm:[&_td]:text-right ' +
  'max-sm:[&_td[data-label]:not(:empty)]:before:text-left max-sm:[&_td[data-label]:not(:empty)]:before:text-xs max-sm:[&_td[data-label]:not(:empty)]:before:font-medium max-sm:[&_td[data-label]:not(:empty)]:before:text-muted-foreground max-sm:[&_td[data-label]:not(:empty)]:before:content-[attr(data-label)]';

type VarianceRowKey =
  | 'baseWage'
  | 'allowances'
  | 'overtimeAndNight'
  | 'bonusAndRetro'
  | 'employeeInsurance'
  | 'pit'
  | 'deductions'
  | 'expenseReimbursement'
  | 'net';

const VARIANCE_ROWS: readonly { key: VarianceRowKey; invertGood?: boolean; emphasize?: boolean }[] = [
  { key: 'baseWage' },
  { key: 'allowances' },
  { key: 'overtimeAndNight' },
  { key: 'bonusAndRetro' },
  { key: 'employeeInsurance', invertGood: true },
  { key: 'pit', invertGood: true },
  { key: 'deductions', invertGood: true },
  { key: 'expenseReimbursement' },
  { key: 'net', emphasize: true },
];

const SEVERITY_BADGE: Record<HrSelfHubActionSeverity, 'destructive' | 'warning' | 'secondary'> = {
  high: 'destructive',
  medium: 'warning',
  info: 'secondary',
};

const AUTH_BADGE: Record<
  HrPitAuthorizationStatus,
  'outline' | 'warning' | 'secondary' | 'success' | 'destructive'
> = {
  not_requested: 'outline',
  pending_employee: 'warning',
  pending_sign: 'secondary',
  authorized: 'success',
  declined: 'destructive',
  not_applicable: 'outline',
};

const ELIGIBILITY_BADGE: Record<
  HrPitEligibilityStatus,
  'success' | 'warning' | 'destructive' | 'outline'
> = {
  eligible: 'success',
  unverified: 'warning',
  ineligible_mid_year: 'outline',
  ineligible_multi_income: 'destructive',
  ineligible_ended: 'outline',
  ineligible_flat_tax: 'outline',
};

const ONBOARDING_BADGE = {
  pending: 'warning',
  approved: 'success',
  rejected: 'destructive',
  cancelled: 'outline',
} as const;

function directionBadgeVariant(
  direction: HrSelfVarianceDirection | null,
): 'success' | 'destructive' | 'secondary' {
  if (direction === 'up') return 'success';
  if (direction === 'down') return 'destructive';
  return 'secondary';
}

function aiModeBadgeVariant(mode: HrSelfHubAiMode): 'proposal' | 'warning' | 'secondary' {
  if (mode === 'used') return 'proposal';
  if (mode === 'over_budget') return 'warning';
  return 'secondary';
}

export function formatSignedDelta(
  value: string,
  formatMoney: (v: string, currency: string) => string,
): string {
  const d = money(value);
  if (d.isZero()) return formatMoney('0', 'VND');
  const absStr = toMoney(d.abs());
  return `${d.greaterThan(0) ? '+' : '-'}${formatMoney(absStr, 'VND')}`;
}

const PCT_FORMATS = new Map<Locale, Intl.NumberFormat>();

function pctFormat(locale: Locale): Intl.NumberFormat {
  let fmt = PCT_FORMATS.get(locale);
  if (!fmt) {
    fmt = new Intl.NumberFormat(FORMAT_LOCALE[locale], {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    });
    PCT_FORMATS.set(locale, fmt);
  }
  return fmt;
}

export function formatSignedPct(pct: string | null, locale: Locale = 'vi'): string | null {
  if (pct === null || pct.trim() === '') return null;
  const d = money(pct);
  const nf = pctFormat(locale);
  if (d.isZero()) return `${nf.format('0.0' as `${number}`)}%`;
  const absStr = d.abs().toFixed(1);
  return `${d.greaterThan(0) ? '+' : '-'}${nf.format(absStr as `${number}`)}%`;
}

interface HubComparisonKey {
  taxYear: number;
  hasComparison: boolean;
  currentMonth: string | null;
  previousMonth: string | null;
}

function isSameComparison(a: HubComparisonKey | null, b: HubComparisonKey | null): boolean {
  if (!a || !b) return false;
  return (
    a.taxYear === b.taxYear &&
    a.hasComparison === b.hasComparison &&
    a.currentMonth === b.currentMonth &&
    a.previousMonth === b.previousMonth
  );
}

function deltaToneClass(value: string, invertGood = false): string {
  const d = money(value);
  if (d.isZero()) return 'text-muted-foreground';
  const positive = d.greaterThan(0);
  const favorable = invertGood ? !positive : positive;
  return favorable ? 'text-success' : 'text-destructive';
}

export function buildTaxYearOptions(currentYear: number): number[] {
  const safeCurrent = Math.min(2100, Math.max(2020, currentYear));
  const years: number[] = [];
  for (let offset = 0; offset < 3; offset += 1) {
    const candidate = safeCurrent - offset;
    if (candidate >= 2020) years.push(candidate);
  }
  return years;
}

function componentValue(comp: HrSelfPayslipComponents, key: VarianceRowKey): string {
  return comp[key];
}

function deltaValue(deltas: HrSelfPayslipVarianceDeltas, key: VarianceRowKey): string {
  return deltas[key];
}

function HrSelfHubSkeleton() {
  const tCommon = useTranslations('common');
  return (
    <div
      className="grid min-w-0 grid-cols-1 divide-y divide-border lg:grid-cols-2 lg:divide-y-0"
      aria-busy="true"
      data-testid="hr-self-hub-skeleton"
    >
      <span className="sr-only">{tCommon('loading')}</span>
      <div className="min-w-0 space-y-3 p-4 sm:p-5 lg:border-r lg:border-b lg:border-border">
        <div className="flex items-center justify-between gap-2">
          <Skeleton className="h-4 w-40" />
          <Skeleton className="h-5 w-24 rounded-full" />
        </div>
        <Skeleton className="h-10 w-full rounded-md" />
        <Skeleton className="h-14 w-full rounded-md" />
        <Skeleton className="h-14 w-full rounded-md" />
      </div>
      <div className="min-w-0 space-y-3 p-4 sm:p-5 lg:border-b lg:border-border">
        <div className="flex items-center justify-between gap-2">
          <Skeleton className="h-4 w-44" />
          <Skeleton className="h-5 w-16 rounded-full" />
        </div>
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <Skeleton className="h-20 w-full rounded-md" />
          <Skeleton className="h-20 w-full rounded-md" />
        </div>
        <Skeleton className="h-11 w-44 rounded-md" />
      </div>
      <div className="min-w-0 space-y-3 p-4 sm:p-5 lg:border-r lg:border-border">
        <Skeleton className="h-4 w-48" />
        <div className="flex flex-wrap gap-1.5">
          <Skeleton className="h-5 w-28 rounded-full" />
          <Skeleton className="h-5 w-32 rounded-full" />
        </div>
        <Skeleton className="h-28 w-full rounded-md" />
      </div>
      <div className="min-w-0 space-y-3 p-4 sm:p-5">
        <Skeleton className="h-4 w-44" />
        <div className="grid grid-cols-2 gap-2">
          <Skeleton className="h-10 w-full rounded-md" />
          <Skeleton className="h-10 w-full rounded-md" />
          <Skeleton className="h-10 w-full rounded-md" />
          <Skeleton className="h-10 w-full rounded-md" />
        </div>
        <Skeleton className="h-16 w-full rounded-md" />
      </div>
    </div>
  );
}

export interface HrSelfServiceHubPanelProps {
  linked: boolean;
  onJumpToSection: (targetTab: 'pay' | 'profile', targetAnchor: string) => void;
  dataOverride?: HrSelfHubReadResult | undefined;
  aiStatusOverride?: HrSelfHubAiStatusResult | undefined;
  errorOverride?: unknown;
  initialExplainOverride?: HrSelfPayslipVarianceExplainResult | null | undefined;
}

export function HrSelfServiceHubPanel({
  linked,
  onJumpToSection,
  dataOverride,
  aiStatusOverride,
  errorOverride,
  initialExplainOverride,
}: HrSelfServiceHubPanelProps) {
  const uid = useId();
  const t = useTranslations('hrMy.hub');
  const tMy = useTranslations('hrMy');
  const td = useTranslations('hrDeclarations.pitFinalization');
  const f = useFormat();
  const lang = useLocale() === 'en' ? 'en' : 'vi';

  const currentYear = Number(vietnamToday().slice(0, 4));
  const [taxYear, setTaxYear] = useState<number>(dataOverride?.taxYear ?? currentYear);
  const [varianceExpanded, setVarianceExpanded] = useState(false);

  const scopeKey = `${taxYear}:${lang}`;
  const scopeKeyRef = useRef(scopeKey);
  const explainReqRef = useRef(0);
  useEffect(() => {
    scopeKeyRef.current = scopeKey;
  }, [scopeKey]);

  const [explainState, setExplainState] = useState<{
    scopeKey: string;
    data: HrSelfPayslipVarianceExplainResult;
  } | null>(initialExplainOverride ? { scopeKey, data: initialExplainOverride } : null);
  const [staleExplainScope, setStaleExplainScope] = useState<string | null>(null);

  const hubQ = useQuery({
    ...orpc.hr.self.hub.read.queryOptions({ input: { taxYear } }),
    ...ONCE,
    gcTime: 0,
    enabled: linked && dataOverride === undefined && errorOverride === undefined,
  });

  const aiStatusQ = useQuery({
    ...orpc.hr.self.hub.aiStatus.queryOptions({ input: {} }),
    ...ONCE,
    gcTime: 0,
    enabled:
      linked &&
      aiStatusOverride === undefined &&
      dataOverride === undefined &&
      errorOverride === undefined,
  });

  const explainMut = useMutation({
    mutationFn: async (vars: {
      taxYear: number;
      lang: 'vi' | 'en';
      scopeKey: string;
      requestId: number;
      expectedComparison: HubComparisonKey | null;
    }) =>
      client.hr.self.hub.explainVariance({
        taxYear: vars.taxYear,
        lang: vars.lang,
        withAi: true,
      }),
    onSuccess: (res, vars) => {
      if (vars.requestId !== explainReqRef.current || vars.scopeKey !== scopeKeyRef.current) return;
      const current = displayedComparisonRef.current;
      const resComparison: HubComparisonKey = {
        taxYear: res.taxYear,
        hasComparison: res.hasComparison,
        currentMonth: res.currentMonth,
        previousMonth: res.previousMonth,
      };
      if (!res.linked || !isSameComparison(current, resComparison)) {
        setStaleExplainScope(vars.scopeKey);
        if (
          dataOverride === undefined &&
          current !== null &&
          res.taxYear === current.taxYear &&
          isSameComparison(vars.expectedComparison, current)
        ) {
          void hubQ.refetch();
        }
        return;
      }
      setStaleExplainScope(null);
      setExplainState({ scopeKey: vars.scopeKey, data: res });
    },
  });

  const data = dataOverride ?? hubQ.data;
  const aiStatus = aiStatusOverride ?? aiStatusQ.data;
  const queryError = errorOverride ?? hubQ.error;
  const isPending =
    linked && dataOverride === undefined && errorOverride === undefined && hubQ.isPending;

  const overrideTaxYear = dataOverride?.taxYear;
  useEffect(() => {
    if (overrideTaxYear !== undefined) {
      setTaxYear((prev) => (prev === overrideTaxYear ? prev : overrideTaxYear));
    }
  }, [overrideTaxYear]);

  const hubDataTaxYear = hubQ.data?.taxYear;
  useEffect(() => {
    if (
      dataOverride !== undefined ||
      hubQ.isPending ||
      hubQ.isFetching ||
      hubDataTaxYear === undefined
    ) {
      return;
    }
    setTaxYear((prev) => (prev === hubDataTaxYear ? prev : hubDataTaxYear));
  }, [dataOverride, hubDataTaxYear, hubQ.isFetching, hubQ.isPending]);

  const pv = data?.payslipVariance ?? null;
  const pit = data?.pitSummary ?? null;
  const profile = data?.onboardingProfile ?? null;
  const readiness = data?.readiness ?? null;
  const displayedComparison: HubComparisonKey | null = useMemo(
    () =>
      data
        ? {
            taxYear: data.taxYear,
            hasComparison: pv?.hasComparison ?? false,
            currentMonth: pv?.current?.month ?? null,
            previousMonth: pv?.previous?.month ?? null,
          }
        : null,
    [data, pv?.current?.month, pv?.hasComparison, pv?.previous?.month],
  );
  const displayedComparisonRef = useRef<HubComparisonKey | null>(displayedComparison);
  useEffect(() => {
    displayedComparisonRef.current = displayedComparison;
  }, [displayedComparison]);

  const explainResult =
    explainState &&
    explainState.scopeKey === scopeKey &&
    isSameComparison(displayedComparison, {
      taxYear: explainState.data.taxYear,
      hasComparison: explainState.data.hasComparison,
      currentMonth: explainState.data.currentMonth,
      previousMonth: explainState.data.previousMonth,
    })
      ? explainState.data
      : null;
  const explainError =
    explainMut.error && explainMut.variables?.scopeKey === scopeKey ? explainMut.error : undefined;
  const explainStale = staleExplainScope === scopeKey && !explainError;
  const explainingThisScope =
    explainMut.isPending && explainMut.variables?.scopeKey === scopeKey;

  const taxYearOptions = useMemo(() => {
    const base = buildTaxYearOptions(currentYear);
    if (!base.includes(taxYear)) {
      return [taxYear, ...base].sort((a, b) => b - a);
    }
    return base;
  }, [currentYear, taxYear]);

  if (!linked || (data && !data.linked)) {
    return (
      <Card
        className="block space-y-2 p-4"
        data-testid="hr-self-service-hub-panel"
      >
        <div data-testid="hr-self-service-hub-unlinked" className="space-y-1">
          <h2 className="text-base font-semibold text-foreground">{t('unlinkedTitle')}</h2>
          <p className="text-sm text-subtle-foreground">{t('unlinkedHint')}</p>
        </div>
      </Card>
    );
  }

  const signedNetPct = formatSignedPct(pv?.netChangePct ?? null, lang);

  return (
    <Card
      className="block min-w-0 gap-0 overflow-hidden p-0 print:hidden"
      data-testid="hr-self-service-hub-panel"
    >
      <div className="flex flex-wrap items-end justify-between gap-3 border-b border-border p-4 sm:px-5">
        <div className="min-w-0 flex-1 self-start">
          <h2 className="text-base font-semibold text-balance text-foreground">{t('title')}</h2>
          <p className="mt-1 text-xs text-subtle-foreground">{t('subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <div className="space-y-1">
            <Label htmlFor={`${uid}-tax-year`}>{t('pit.taxYearLabel')}</Label>
            <NativeSelect
              id={`${uid}-tax-year`}
              className={`w-28 ${PHONE_SELECT}`}
              value={String(taxYear)}
              onChange={(ev) => {
                const nextYear = Number(ev.target.value);
                if (Number.isInteger(nextYear)) {
                  explainReqRef.current += 1;
                  setExplainState(null);
                  setStaleExplainScope(null);
                  explainMut.reset();
                  setTaxYear(nextYear);
                }
              }}
              data-testid="hr-self-hub-tax-year"
            >
              {taxYearOptions.map((y) => (
                <NativeSelectOption key={y} value={String(y)}>
                  {y}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={`${PHONE_TARGET} min-h-11 shrink-0`}
            loading={isPending || hubQ.isFetching}
            onClick={() => {
              explainReqRef.current += 1;
              setExplainState(null);
              setStaleExplainScope(null);
              explainMut.reset();
              void hubQ.refetch();
              void aiStatusQ.refetch();
            }}
            data-testid="hr-self-hub-refresh"
          >
            {t('refreshBtn')}
          </Button>
        </div>
      </div>

      {isPending && !data && <HrSelfHubSkeleton />}

      {Boolean(queryError) && !data && (
        <div className="p-4 sm:p-5">
          <LoadError error={queryError} refetch={hubQ.refetch} isFetching={hubQ.isFetching} />
        </div>
      )}

      {data && readiness && (
        <div className="grid min-w-0 grid-cols-1 divide-y divide-border lg:grid-cols-2 lg:divide-y-0">
          {/* Pillar 1: Action Readiness Checklist */}
          <section
            className="min-w-0 space-y-3 p-4 sm:p-5 lg:border-r lg:border-b lg:border-border"
            aria-labelledby={`${uid}-readiness-heading`}
            data-testid="hr-self-hub-readiness"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 id={`${uid}-readiness-heading`} className="text-sm font-semibold text-balance text-foreground">
                {t('readiness.title')}
              </h3>
              <Badge
                variant={readiness.pendingActionCount === 0 ? 'success' : 'warning'}
                data-testid="hr-self-hub-pending-count"
              >
                {readiness.pendingActionCount === 0
                  ? t('readiness.allClearBadge')
                  : t('readiness.pendingBadge', { count: f.number(readiness.pendingActionCount) })}
              </Badge>
            </div>

            <div className="space-y-1.5 rounded-md bg-muted/30 p-3">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="text-muted-foreground">{t('readiness.progressAria')}</span>
                <span className="font-semibold text-foreground tabular-nums" data-testid="hr-self-hub-score-pct">
                  {t('readiness.scoreLabel', { score: f.number(readiness.scorePct) })}
                </span>
              </div>
              <div
                role="progressbar"
                aria-label={t('readiness.progressAria')}
                aria-valuenow={readiness.scorePct}
                aria-valuemin={0}
                aria-valuemax={100}
                className="h-2.5 w-full overflow-hidden rounded-full bg-muted"
                data-testid="hr-self-hub-readiness-bar"
              >
                <div
                  className="h-full rounded-full bg-primary transition-[width] duration-300 ease-out motion-reduce:transition-none"
                  style={{ width: `${Math.max(0, Math.min(100, readiness.scorePct))}%` }}
                />
              </div>
            </div>

            {readiness.actionItems.length === 0 ? (
              <div
                className="rounded-md bg-muted/30 p-3 text-xs"
                data-testid="hr-self-hub-all-clear"
              >
                <p className="font-medium text-foreground">{t('readiness.allClearTitle')}</p>
                <p className="mt-0.5 text-muted-foreground">{t('readiness.allClearHint')}</p>
              </div>
            ) : (
              <ul className="divide-y divide-border/70 border-t border-border/70">
                {readiness.actionItems.map((item) => (
                  <li
                    key={item.kind}
                    className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-sm"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <Badge variant={SEVERITY_BADGE[item.severity]}>
                        {t(`readiness.severities.${item.severity}`)}
                      </Badge>
                      <p className="text-sm text-foreground">
                        {t(`readiness.actions.${item.kind}`, { count: f.number(item.count) })}
                      </p>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={`${PHONE_TARGET} min-h-11 shrink-0`}
                      onClick={() => onJumpToSection(item.targetTab, item.targetAnchor)}
                      data-testid={`hr-self-hub-action-${item.kind}`}
                    >
                      {t('readiness.openBtn')}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {/* Pillar 2: MoM Payslip Variance & Ly Explainer */}
          <section
            className="min-w-0 space-y-3 p-4 sm:p-5 lg:border-b lg:border-border"
            aria-labelledby={`${uid}-variance-heading`}
            data-testid="hr-self-hub-variance"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 id={`${uid}-variance-heading`} className="text-sm font-semibold text-balance text-foreground">
                {t('variance.title')}
              </h3>
              {pv?.hasComparison && signedNetPct !== null && (
                <Badge
                  variant={directionBadgeVariant(pv.direction)}
                  className="tabular-nums"
                  data-testid="hr-self-hub-variance-pct"
                >
                  {signedNetPct}
                </Badge>
              )}
            </div>

            {!pv || !pv.current ? (
              <div
                className="rounded-md bg-muted/30 p-3 text-xs"
                data-testid="hr-self-hub-variance-empty"
              >
                <p className="font-medium text-foreground">{t('variance.emptyTitle')}</p>
                <p className="mt-0.5 text-muted-foreground">{t('variance.emptyHint')}</p>
              </div>
            ) : !pv.hasComparison || !pv.previous || !pv.deltas ? (
              <div className="space-y-3" data-testid="hr-self-hub-variance-first-month">
                <p className="text-xs font-medium text-subtle-foreground tabular-nums">
                  {t('variance.latestMonthLabel', { month: pv.current.month })}
                </p>
                <div className="grid grid-cols-1 divide-y divide-border/70 rounded-md bg-muted/30 sm:grid-cols-2 sm:divide-x sm:divide-y-0">
                  <div className="min-w-0 p-3">
                    <div className="text-xs text-muted-foreground">{t('variance.netLabel')}</div>
                    <div className={`mt-0.5 text-base font-semibold text-foreground ${NUM}`}>
                      {f.money(pv.current.net, 'VND')}
                    </div>
                  </div>
                  <div className="min-w-0 p-3">
                    <div className="text-xs text-muted-foreground">{t('variance.grossLabel')}</div>
                    <div className={`mt-0.5 text-base font-semibold text-foreground ${NUM}`}>
                      {f.money(pv.current.gross, 'VND')}
                    </div>
                  </div>
                </div>
                <p className="text-xs text-subtle-foreground">{t('variance.firstMonthHint')}</p>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={`${PHONE_TARGET} min-h-11`}
                  onClick={() => onJumpToSection('pay', '#hr-my-payslips')}
                  data-testid="hr-self-hub-jump-payslips"
                >
                  {t('variance.openPayslipsBtn')}
                </Button>
              </div>
            ) : (
              <div className="space-y-3">
                <p className="text-xs font-medium text-subtle-foreground tabular-nums">
                  {t('variance.periodLabel', {
                    current: pv.current.month,
                    previous: pv.previous.month,
                  })}
                </p>

                <div className="grid grid-cols-1 divide-y divide-border/70 rounded-md bg-muted/30 sm:grid-cols-2 sm:divide-x sm:divide-y-0">
                  <div className="min-w-0 p-3">
                    <div className="text-xs text-muted-foreground">{t('variance.netLabel')}</div>
                    <div className={`mt-0.5 text-base font-semibold text-foreground ${NUM}`}>
                      {f.money(pv.current.net, 'VND')}
                    </div>
                    <div
                      className={`mt-1 text-xs font-medium ${NUM} ${deltaToneClass(pv.deltas.net)}`}
                      data-testid="hr-self-hub-net-delta"
                    >
                      {formatSignedDelta(pv.deltas.net, f.money)}
                    </div>
                    <div className={`text-xs text-muted-foreground ${NUM}`}>
                      {t('variance.previousPrefix', { amount: f.money(pv.previous.net, 'VND') })}
                    </div>
                  </div>

                  <div className="min-w-0 p-3">
                    <div className="text-xs text-muted-foreground">{t('variance.grossLabel')}</div>
                    <div className={`mt-0.5 text-base font-semibold text-foreground ${NUM}`}>
                      {f.money(pv.current.gross, 'VND')}
                    </div>
                    <div
                      className={`mt-1 text-xs font-medium ${NUM} ${deltaToneClass(pv.deltas.gross)}`}
                      data-testid="hr-self-hub-gross-delta"
                    >
                      {formatSignedDelta(pv.deltas.gross, f.money)}
                    </div>
                    <div className={`text-xs text-muted-foreground ${NUM}`}>
                      {t('variance.previousPrefix', { amount: f.money(pv.previous.gross, 'VND') })}
                    </div>
                  </div>
                </div>

                {pv.drivers.length > 0 && (
                  <div className="flex flex-wrap gap-1.5" data-testid="hr-self-hub-variance-drivers">
                    {pv.drivers.map((driver) => (
                      <Badge key={driver} variant="outline">
                        {t(`variance.drivers.${driver}`)}
                      </Badge>
                    ))}
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={`${PHONE_TARGET} min-h-11`}
                    aria-expanded={varianceExpanded}
                    aria-controls={`${uid}-variance-table`}
                    onClick={() => setVarianceExpanded((prev) => !prev)}
                    data-testid="hr-self-hub-variance-toggle"
                  >
                    {varianceExpanded
                      ? t('variance.hideBreakdownBtn')
                      : t('variance.showBreakdownBtn')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className={`${PHONE_TARGET} min-h-11`}
                    onClick={() => onJumpToSection('pay', '#hr-my-payslips')}
                    data-testid="hr-self-hub-jump-payslips"
                  >
                    {t('variance.openPayslipsBtn')}
                  </Button>
                </div>

                {varianceExpanded && (
                  <div
                    id={`${uid}-variance-table`}
                    className="rounded-md bg-muted/20 p-2"
                    data-testid="hr-self-hub-variance-breakdown"
                  >
                    <Table
                      container={{
                        role: 'group',
                        tabIndex: 0,
                        'aria-label': t('variance.title'),
                        className: 'rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      }}
                      className={VARIANCE_STACKED_TABLE_CLASS}
                    >
                      <TableHeader>
                        <TableRow>
                          <TableHead scope="col">{t('variance.cols.component')}</TableHead>
                          <TableHead scope="col" className="text-right">
                            {pv.previous.month}
                          </TableHead>
                          <TableHead scope="col" className="text-right">
                            {pv.current.month}
                          </TableHead>
                          <TableHead scope="col" className="text-right">
                            {t('variance.cols.delta')}
                          </TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {VARIANCE_ROWS.map((row) => {
                          const prevAmt = componentValue(pv.previous!, row.key);
                          const currAmt = componentValue(pv.current!, row.key);
                          const diffAmt = deltaValue(pv.deltas!, row.key);
                          return (
                            <TableRow
                              key={row.key}
                              className={row.emphasize ? 'border-t font-semibold' : undefined}
                              data-testid={`hr-self-hub-variance-row-${row.key}`}
                            >
                              <TableCell className="font-medium text-foreground max-sm:justify-start max-sm:pb-1 max-sm:text-left">
                                {t(`variance.components.${row.key}`)}
                              </TableCell>
                              <TableCell data-label={pv.previous!.month} className={NUM}>
                                {f.money(prevAmt, 'VND')}
                              </TableCell>
                              <TableCell data-label={pv.current!.month} className={NUM}>
                                {f.money(currAmt, 'VND')}
                              </TableCell>
                              <TableCell
                                data-label={t('variance.cols.delta')}
                                className={`${NUM} ${deltaToneClass(diffAmt, row.invertGood)}`}
                              >
                                {formatSignedDelta(diffAmt, f.money)}
                              </TableCell>
                            </TableRow>
                          );
                        })}
                      </TableBody>
                    </Table>
                  </div>
                )}
              </div>
            )}

            {pv?.current && (
              <div className="space-y-2.5 border-t border-border/70 pt-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    className={`${PHONE_TARGET} min-h-11 max-w-full whitespace-normal text-left`}
                    loading={explainingThisScope}
                    onClick={() => {
                      const requestId = ++explainReqRef.current;
                      setStaleExplainScope(null);
                      explainMut.mutate({
                        taxYear,
                        lang,
                        scopeKey,
                        requestId,
                        expectedComparison: displayedComparison,
                      });
                    }}
                    data-testid="hr-self-hub-ly-explain"
                  >
                    {explainingThisScope
                      ? t('variance.lyExplainingBtn')
                      : t('variance.lyExplainBtn')}
                  </Button>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge
                    variant="outline"
                    className="h-auto max-w-full whitespace-normal py-1 text-left"
                    data-testid="hr-self-hub-privacy-badge"
                  >
                    {t('variance.privacyBadge')}
                  </Badge>
                </div>

                {aiStatus && (aiStatus.aiStopped || aiStatus.aiBudgetSpent) && (
                  <p
                    className="rounded-md border border-warning/30 bg-warning/10 p-2 text-xs text-foreground"
                    data-testid="hr-self-hub-ai-status-notice"
                  >
                    {aiStatus.aiStopped ? t('variance.aiStoppedHint') : t('variance.aiBudgetHint')}
                  </p>
                )}

                {explainError && (
                  <div data-testid="hr-self-hub-ly-error">
                    <ErrorText>{errorMessage(explainError)}</ErrorText>
                  </div>
                )}

                {explainStale && (
                  <p
                    className="rounded-md border border-warning/30 bg-warning/10 p-2 text-xs text-foreground"
                    data-testid="hr-self-hub-ly-stale-notice"
                  >
                    {t('variance.lyStaleNotice')}
                  </p>
                )}

                {explainResult && (
                  <div
                    className="space-y-2 rounded-md bg-muted/30 p-3 text-sm"
                    data-testid="hr-self-hub-ly-result"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-foreground">
                        {t('variance.lyResultHeading')}
                      </span>
                      <Badge
                        variant={aiModeBadgeVariant(explainResult.ai)}
                        data-testid="hr-self-hub-ly-mode"
                      >
                        {t(`variance.aiModes.${explainResult.ai}`)}
                      </Badge>
                    </div>

                    {explainResult.ai !== 'used' ? (
                      <Alert data-testid="hr-self-hub-ly-fallback-banner">
                        <AlertTitle>{t('variance.lyFallbackTitle')}</AlertTitle>
                        <AlertDescription>
                          {explainResult.deterministicSummary || explainResult.summary}
                        </AlertDescription>
                      </Alert>
                    ) : (
                      <p className="text-sm text-foreground">{explainResult.summary}</p>
                    )}

                    {explainResult.highlights.length > 0 && (
                      <div>
                        <p className="text-xs font-medium text-foreground">
                          {t('variance.lyHighlightsTitle')}
                        </p>
                        <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs text-muted-foreground">
                          {explainResult.highlights.map((item, idx) => (
                            <li key={`${idx}-${item}`}>{item}</li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {explainResult.nextActions.length > 0 && (
                      <div>
                        <p className="text-xs font-medium text-foreground">
                          {t('variance.lyNextActionsTitle')}
                        </p>
                        <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs text-muted-foreground">
                          {explainResult.nextActions.map((step, idx) => (
                            <li key={`${idx}-${step}`}>{step}</li>
                          ))}
                        </ul>
                      </div>
                    )}

                    <p className="text-xs text-muted-foreground">{t('variance.lyDisclaimer')}</p>
                  </div>
                )}
              </div>
            )}
          </section>

          {/* Pillar 3: Annual PIT & 03/TNCN Summary */}
          {pit && (
            <section
              className="min-w-0 space-y-3 p-4 sm:p-5 lg:border-r lg:border-border"
              aria-labelledby={`${uid}-pit-heading`}
              data-testid="hr-self-hub-pit"
            >
              <h3 id={`${uid}-pit-heading`} className="text-sm font-semibold text-balance text-foreground">
                {t('pit.title')}
              </h3>

              <div className="flex flex-wrap gap-1.5">
                <Badge variant="outline" className="tabular-nums">
                  {t('pit.approvedMonthsBadge', { count: f.number(pit.approvedMonthsCount) })}
                </Badge>
                {pit.eligibilityStatus && (
                  <Badge variant={ELIGIBILITY_BADGE[pit.eligibilityStatus]}>
                    {td(`eligibility.${pit.eligibilityStatus}`)}
                  </Badge>
                )}
                <Badge
                  variant={pit.authorizationStatus ? AUTH_BADGE[pit.authorizationStatus] : 'outline'}
                  data-testid="hr-self-hub-pit-auth-status"
                >
                  {pit.authorizationStatus
                    ? td(`authStatuses.${pit.authorizationStatus}`)
                    : t('pit.authNotRecorded')}
                </Badge>
                <Badge
                  variant={pit.certificate03Issued ? 'success' : 'outline'}
                  className="h-auto max-w-full whitespace-normal text-left"
                  data-testid="hr-self-hub-cert03-status"
                >
                  {pit.certificate03Issued
                    ? pit.certificate03Ref
                      ? t('pit.cert03IssuedWithRef', { ref: pit.certificate03Ref })
                      : t('pit.cert03Issued')
                    : t('pit.cert03Pending')}
                </Badge>
              </div>

              <dl className="grid grid-cols-1 gap-x-4 gap-y-2.5 rounded-md bg-muted/30 p-3 text-sm sm:grid-cols-2">
                <div>
                  <dt className="text-xs text-muted-foreground">{t('pit.grossYtd')}</dt>
                  <dd className={`font-medium text-foreground ${NUM}`}>
                    {f.money(pit.grossYtd, 'VND')}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">{t('pit.insuranceYtd')}</dt>
                  <dd className={`font-medium text-foreground ${NUM}`}>
                    {f.money(pit.employeeInsuranceYtd, 'VND')}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">{t('pit.taxableYtd')}</dt>
                  <dd className={`font-medium text-foreground ${NUM}`}>
                    {f.money(pit.taxableIncomeYtd, 'VND')}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">{t('pit.pitWithheldYtd')}</dt>
                  <dd className={`font-medium text-foreground ${NUM}`}>
                    {f.money(pit.pitWithheldYtd, 'VND')}
                  </dd>
                </div>
                <div className="border-t border-border/60 pt-2 sm:col-span-2">
                  <dt className="text-xs text-muted-foreground">{t('pit.netYtd')}</dt>
                  <dd className={`font-semibold text-foreground ${NUM}`}>
                    {f.money(pit.netYtd, 'VND')}
                  </dd>
                </div>
              </dl>

              <div className="space-y-1 text-xs text-subtle-foreground">
                <p>{t('pit.ytdScopeHelp')}</p>
                <p>{lang === 'vi' ? pit.electronicCertificateNote : t('pit.electronicCertHelp')}</p>
                <p>{lang === 'vi' ? pit.notSentNotice : t('pit.notSentHelp')}</p>
              </div>

              <Button
                type="button"
                size="sm"
                variant="outline"
                className={`${PHONE_TARGET} min-h-11`}
                onClick={() => onJumpToSection('pay', '#hr-my-pit')}
                data-testid="hr-self-hub-jump-pit"
              >
                {t('pit.jumpPitBtn')}
              </Button>
            </section>
          )}

          {/* Pillar 4: Onboarding & Profile Readiness */}
          {profile && (
            <section
              className="min-w-0 space-y-3 p-4 sm:p-5"
              aria-labelledby={`${uid}-profile-heading`}
              data-testid="hr-self-hub-profile"
            >
              <h3 id={`${uid}-profile-heading`} className="text-sm font-semibold text-balance text-foreground">
                {t('profile.title')}
              </h3>

              <div className="space-y-2">
                <p className="text-xs text-subtle-foreground">{t('profile.presenceHeading')}</p>
                <div className="grid grid-cols-2 gap-2">
                  {(
                    [
                      {
                        key: 'nationalId',
                        present: profile.hasNationalId,
                        testId: 'hr-self-hub-presence-cccd',
                      },
                      {
                        key: 'taxCode',
                        present: profile.hasTaxCode,
                        testId: 'hr-self-hub-presence-mst',
                      },
                      {
                        key: 'insuranceNumber',
                        present: profile.hasInsuranceNumber,
                        testId: 'hr-self-hub-presence-bhxh',
                      },
                      {
                        key: 'bankAccount',
                        present: profile.hasBankAccount,
                        testId: 'hr-self-hub-presence-bank',
                      },
                    ] as const
                  ).map((field) => (
                    <div
                      key={field.key}
                      className="flex flex-wrap items-center justify-between gap-1.5 rounded-md bg-muted/30 px-2.5 py-2 text-xs"
                      data-testid={field.testId}
                    >
                      <span className="font-medium text-foreground">
                        {t(`profile.fields.${field.key}`)}
                      </span>
                      <Badge variant={field.present ? 'success' : 'warning'}>
                        {field.present ? t('profile.onFile') : t('profile.missing')}
                      </Badge>
                    </div>
                  ))}
                </div>
              </div>

              <div className="space-y-1.5 rounded-md bg-muted/30 p-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-foreground tabular-nums">
                    {t('profile.docsProgress', {
                      verified: f.number(profile.mandatoryDocuments.verifiedCount),
                      total: f.number(profile.mandatoryDocuments.totalRequired),
                    })}
                  </span>
                  <div className="flex flex-wrap gap-1">
                    {profile.mandatoryDocuments.pendingCount > 0 && (
                      <Badge variant="warning">
                        {t('profile.docsPendingBadge', {
                          count: f.number(profile.mandatoryDocuments.pendingCount),
                        })}
                      </Badge>
                    )}
                    {profile.mandatoryDocuments.expiredCount > 0 && (
                      <Badge variant="destructive">
                        {t('profile.docsExpiredBadge', {
                          count: f.number(profile.mandatoryDocuments.expiredCount),
                        })}
                      </Badge>
                    )}
                  </div>
                </div>
                {profile.mandatoryDocuments.missingKinds.length > 0 && (
                  <p className="text-muted-foreground">
                    {t('profile.docsMissingLabel', {
                      kinds: profile.mandatoryDocuments.missingKinds
                        .map((k) => tMy(`documents.kinds.${k}`))
                        .join(', '),
                    })}
                  </p>
                )}
              </div>

              <dl className="divide-y divide-border/70 border-t border-border/70 text-xs">
                <div className="flex items-center justify-between gap-2 py-2">
                  <dt className="text-subtle-foreground">{t('profile.onboardingLatestLabel')}</dt>
                  <dd>
                    {profile.latestOnboarding ? (
                      <Badge variant={ONBOARDING_BADGE[profile.latestOnboarding.status]}>
                        {tMy(`onboarding.statuses.${profile.latestOnboarding.status}`)}
                      </Badge>
                    ) : (
                      <Badge variant="outline">{t('profile.onboardingNotSubmitted')}</Badge>
                    )}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2 py-2">
                  <dt className="text-subtle-foreground">{t('profile.pendingChangesLabel')}</dt>
                  <dd className="font-semibold text-foreground tabular-nums">
                    {f.number(profile.pendingProfileChangeCount)}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2 py-2">
                  <dt className="text-subtle-foreground">{t('profile.pendingLettersLabel')}</dt>
                  <dd className="font-semibold text-foreground tabular-nums">
                    {f.number(profile.pendingLetterRequestCount)}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2 py-2">
                  <dt className="text-subtle-foreground">{t('profile.pendingPoliciesLabel')}</dt>
                  <dd className="font-semibold text-foreground tabular-nums">
                    {f.number(profile.pendingPolicyCount)}
                  </dd>
                </div>
              </dl>

              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={`${PHONE_TARGET} min-h-11`}
                  onClick={() => onJumpToSection('profile', '#hr-my-documents')}
                  data-testid="hr-self-hub-jump-documents"
                >
                  {t('profile.jumpDocumentsBtn')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={`${PHONE_TARGET} min-h-11`}
                  onClick={() => onJumpToSection('profile', '#hr-my-profile-letters')}
                  data-testid="hr-self-hub-jump-profile-letters"
                >
                  {t('profile.jumpProfileLettersBtn')}
                </Button>
              </div>
            </section>
          )}
        </div>
      )}
    </Card>
  );
}
