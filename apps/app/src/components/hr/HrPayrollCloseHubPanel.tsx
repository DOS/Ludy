// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 28C (S28C-2, #9006): Unified /hr/payroll Monthly Payroll Close Hub panel with
// 6-step close checklist, exact decimal KPIs, 1-click navigation across payroll/declarations/
// attendance panels, and inline zero-PII metered Ly pre-disbursement audit.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  vietnamToday,
  type HrPayrollCloseAiMode,
  type HrPayrollCloseGateId,
  type HrPayrollCloseHubAiStatusResult,
  type HrPayrollCloseHubAuditResult,
  type HrPayrollCloseHubResult,
  type HrPayrollCloseOverallStatus,
  type HrPayrollCloseStep,
  type HrPayrollCloseStepStatus,
} from '@ludy/kernel-contract';
import { money, toMoney } from '@ludy/l10n-vn';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { cn } from '@ludy/ui/lib/utils';
import { scrollAndHighlightTarget } from './hr-scroll-arrival.ts';
import { ErrorText, LoadError } from '../ui.tsx';
import { useFormat } from '../../i18n/provider.tsx';
import { client, errorMessage, orpc } from '../../lib/api.ts';
import { PHONE_TARGET } from '../../lib/touch-target.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const PHONE_SELECT = 'min-h-11 [&_select]:min-h-11';
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

const OVERALL_BADGE_VARIANT: Record<
  HrPayrollCloseOverallStatus,
  'destructive' | 'warning' | 'success' | 'brand'
> = {
  blocked: 'destructive',
  attention: 'warning',
  ready: 'success',
  closed: 'brand',
};

const STEP_BADGE_VARIANT: Record<
  HrPayrollCloseStepStatus,
  'success' | 'warning' | 'destructive' | 'secondary'
> = {
  done: 'success',
  warning: 'warning',
  blocked: 'destructive',
  pending: 'secondary',
};

function aiModeBadgeVariant(mode: HrPayrollCloseAiMode): 'proposal' | 'warning' | 'secondary' {
  if (mode === 'used') return 'proposal';
  if (mode === 'over_budget') return 'warning';
  return 'secondary';
}

export function formatSignedVndDelta(
  value: string,
  formatMoney: (v: string, currency?: string) => string,
): string {
  const dec = money(value);
  if (dec.isZero()) return formatMoney('0', 'VND');
  const absStr = toMoney(dec.abs());
  return `${dec.greaterThan(0) ? '+' : '-'}${formatMoney(absStr, 'VND')}`;
}

export function buildCloseHubMonthOptions(
  anchorMonth: string,
  extraMonths: readonly (string | undefined)[] = [],
): string[] {
  const safeAnchor = MONTH_RE.test(anchorMonth) ? anchorMonth : '2026-12';
  const [yStr, mStr] = safeAnchor.split('-');
  let year = Number(yStr);
  let month = Number(mStr);
  const options = new Set<string>();
  for (let i = 0; i < 12; i += 1) {
    options.add(`${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`);
    month -= 1;
    if (month < 1) {
      month = 12;
      year -= 1;
    }
  }
  for (const extra of extraMonths) {
    if (extra && MONTH_RE.test(extra)) {
      options.add(extra);
    }
  }
  return [...options].sort((a, b) => b.localeCompare(a));
}

export function buildCrossRouteHref(
  orgSlug: string | undefined,
  targetRoute: string,
  targetSectionAnchor: string,
): string {
  const trimmedSlug = orgSlug?.trim() ?? '';
  if (trimmedSlug !== '') {
    return `/${encodeURIComponent(trimmedSlug)}${targetRoute}${targetSectionAnchor}`;
  }
  return `${targetRoute}${targetSectionAnchor}`;
}

function deltaToneClass(value: string): string {
  const dec = money(value);
  if (dec.isZero()) return 'text-success';
  return 'text-destructive';
}

function resolveStepActionLabel(
  step: HrPayrollCloseStep,
  data: HrPayrollCloseHubResult,
  t: ReturnType<typeof useTranslations<'hrPayroll.closeHub'>>,
): string {
  if (step.id === 'run_approval') {
    return data.gates.runApproval.runState === 'missing'
      ? t('steps.run_approval.openRunsBtn')
      : t('steps.run_approval.openSheetBtn');
  }
  if (step.id === 'preclose_inputs') {
    return step.targetSectionAnchor === '#hr-attendance-tabpanel-approvals'
      ? t('steps.preclose_inputs.openApprovalsBtn')
      : t('steps.preclose_inputs.openTimesheetBtn');
  }
  return t(`steps.${step.id}.openBtn`);
}

interface MetricPill {
  key: string;
  label: string;
  tone?: 'default' | 'destructive' | 'warning' | 'success';
}

function metricToneClass(tone: MetricPill['tone']): string {
  if (tone === 'destructive') return 'border-destructive/30 bg-destructive/10 text-destructive';
  if (tone === 'warning') return 'border-warning/30 bg-warning/10 text-warning';
  if (tone === 'success') return 'border-success/30 bg-success/10 text-success';
  return 'border-border bg-muted/40 text-foreground';
}

function buildStepMetrics(
  gateId: HrPayrollCloseGateId,
  data: HrPayrollCloseHubResult,
  t: ReturnType<typeof useTranslations<'hrPayroll.closeHub'>>,
  f: ReturnType<typeof useFormat>,
): MetricPill[] {
  const { gates } = data;
  if (gateId === 'run_approval') {
    const g = gates.runApproval;
    const pills: MetricPill[] = [
      { key: 'runState', label: t('metrics.runState', { value: t(`runStates.${g.runState}`) }) },
      { key: 'headcount', label: t('metrics.headcount', { count: f.number(g.headcount) }) },
    ];
    if (g.refusedLinesCount > 0) {
      pills.push({
        key: 'refused',
        label: t('metrics.refusedLines', { count: f.number(g.refusedLinesCount) }),
        tone: 'destructive',
      });
    }
    if (g.hasPriorApprovedRun && g.varianceAnomalyCount > 0) {
      pills.push({
        key: 'variance',
        label: t('metrics.varianceAlerts', { count: f.number(g.varianceAnomalyCount) }),
        tone: 'warning',
      });
    }
    return pills;
  }

  if (gateId === 'preclose_inputs') {
    const g = gates.precloseInputs;
    const pills: MetricPill[] = [
      {
        key: 'leave',
        label: t('metrics.pendingLeave', { count: f.number(g.pendingLeaveCount) }),
        tone: g.pendingLeaveCount > 0 ? 'destructive' : 'default',
      },
      {
        key: 'ot',
        label: t('metrics.pendingOt', { count: f.number(g.pendingOvertimeCount) }),
        tone: g.pendingOvertimeCount > 0 ? 'destructive' : 'default',
      },
      {
        key: 'corr',
        label: t('metrics.pendingCorrections', {
          count: f.number(g.pendingAttendanceCorrectionsCount),
        }),
        tone: g.pendingAttendanceCorrectionsCount > 0 ? 'destructive' : 'default',
      },
      {
        key: 'timesheet',
        label: t('metrics.timesheetState', {
          value: t(`timesheetStates.${g.timesheetPeriodStatus}`),
        }),
        tone: g.timesheetFrozen ? 'success' : 'warning',
      },
    ];
    if (g.unsettledOffboardingCount > 0) {
      pills.push({
        key: 'offboarding',
        label: t('metrics.unsettledOffboarding', {
          count: f.number(g.unsettledOffboardingCount),
        }),
        tone: 'destructive',
      });
    }
    return pills;
  }

  if (gateId === 'gl_reconcile') {
    const g = gates.glReconcile;
    return [
      {
        key: 'glStatus',
        label: t('metrics.glStatus', { value: t(`glStatuses.${g.status}`) }),
        tone:
          g.status === 'matched'
            ? 'success'
            : g.status === 'mismatch' || g.status === 'unposted'
              ? 'destructive'
              : 'warning',
      },
      {
        key: 'voucherPosted',
        label: t('metrics.voucherPosted', {
          value: g.voucherPosted ? t('metrics.postedYes') : t('metrics.postedNo'),
        }),
      },
      {
        key: 'glDelta',
        label: t('metrics.glDelta', {
          delta: formatSignedVndDelta(g.glTotalDelta, f.money),
        }),
        tone: money(g.glTotalDelta).isZero() ? 'default' : 'destructive',
      },
    ];
  }

  if (gateId === 'bhxh_c12') {
    const g = gates.bhxhC12;
    const pills: MetricPill[] = [
      {
        key: 'bhxhStatus',
        label: t('metrics.bhxhStatus', { value: t(`bhxhStatuses.${g.status}`) }),
        tone:
          g.status === 'matched'
            ? 'success'
            : g.status === 'mismatch'
              ? 'destructive'
              : 'warning',
      },
      {
        key: 'c12Imported',
        label: t('metrics.c12Imported', {
          value: g.c12Imported ? t('metrics.importedYes') : t('metrics.importedNo'),
        }),
      },
      {
        key: 'c12Delta',
        label: t('metrics.c12Delta', {
          delta: formatSignedVndDelta(g.c12TotalDelta, f.money),
        }),
        tone: money(g.c12TotalDelta).isZero() ? 'default' : 'destructive',
      },
      {
        key: 'd02',
        label: t('metrics.d02Movements', { count: f.number(g.d02MovementCount) }),
      },
    ];
    if (g.missingInsuranceNumberCount > 0) {
      pills.push({
        key: 'missingBhxh',
        label: t('metrics.missingInsurance', { count: f.number(g.missingInsuranceNumberCount) }),
        tone: 'warning',
      });
    }
    return pills;
  }

  if (gateId === 'disbursement_bank') {
    const g = gates.disbursementBank;
    return [
      {
        key: 'bankReady',
        label: t('metrics.bankReady', {
          ready: f.number(g.bankReadyCount),
          payable: f.number(g.payableCount),
        }),
        tone: g.missingBankCount === 0 && g.payableCount > 0 ? 'success' : 'default',
      },
      {
        key: 'missingBank',
        label: t('metrics.missingBank', { count: f.number(g.missingBankCount) }),
        tone: g.missingBankCount > 0 ? 'destructive' : 'default',
      },
      {
        key: 'bankTemplate',
        label: t('metrics.bankTemplate', {
          value: g.hasBankTemplate ? t('metrics.configuredYes') : t('metrics.configuredNo'),
        }),
      },
      {
        key: 'paymentVoucher',
        label: t('metrics.paymentVoucher', {
          value: t(`paymentVoucherStatuses.${g.paymentVoucherStatus}`),
        }),
        tone: g.paymentVoucherStatus === 'verified' ? 'success' : 'default',
      },
    ];
  }

  const g = gates.payslipDelivery;
  const pills: MetricPill[] = [
    {
      key: 'published',
      label: t('metrics.publishedPayslips', { count: f.number(g.publishedCount) }),
    },
    {
      key: 'confirmed',
      label: t('metrics.confirmedPayslips', { count: f.number(g.confirmedCount) }),
    },
    {
      key: 'disputed',
      label: t('metrics.disputedPayslips', { count: f.number(g.disputedCount) }),
      tone: g.disputedCount > 0 ? 'destructive' : 'default',
    },
    {
      key: 'emailed',
      label: t('metrics.emailedPayslips', { count: f.number(g.emailedCount) }),
    },
  ];
  if (g.failedEmailCount > 0) {
    pills.push({
      key: 'failedEmail',
      label: t('metrics.failedEmails', { count: f.number(g.failedEmailCount) }),
      tone: 'warning',
    });
  }
  return pills;
}

export function resolveActiveCloseGateId(
  steps: readonly HrPayrollCloseStep[],
  selectedGateId: HrPayrollCloseGateId | null,
): HrPayrollCloseGateId | null {
  if (selectedGateId && steps.some((step) => step.id === selectedGateId)) {
    return selectedGateId;
  }
  return steps.find((step) => step.status !== 'done')?.id ?? null;
}

function HrPayrollCloseHubSkeleton() {
  const tCommon = useTranslations('common');
  return (
    <div
      className="space-y-5"
      aria-busy="true"
      data-testid="hr-payroll-close-hub-skeleton"
    >
      <span className="sr-only">{tCommon('loading')}</span>
      <Skeleton className="h-14 w-full rounded-md" />
      <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {[0, 1, 2, 3].map((idx) => (
          <Skeleton key={idx} className="h-20 w-full rounded-md" />
        ))}
      </div>
      <div className="grid min-w-0 grid-cols-1 gap-3 lg:grid-cols-2">
        {[0, 1, 2, 3, 4, 5].map((idx) => (
          <Skeleton key={idx} className="h-32 w-full rounded-md" />
        ))}
      </div>
    </div>
  );
}

export interface HrPayrollCloseHubLegalEntityOption {
  id: string;
  name: string;
}

export interface HrPayrollCloseHubPanelProps {
  orgSlug?: string | undefined;
  legalEntities?: ReadonlyArray<HrPayrollCloseHubLegalEntityOption> | undefined;
  selectedLegalEntityId?: string | undefined;
  activeRunMonth?: string | undefined;
  onSelectRun?: ((runId: string) => void) | undefined;
  onJumpToLocalAnchor?: ((anchor: string) => void) | undefined;
  onScopeChange?:
    | ((scope: { month: string; legalEntityId: string; runId: string | null }) => void)
    | undefined;
  dataOverride?: HrPayrollCloseHubResult | undefined;
  aiStatusOverride?: HrPayrollCloseHubAiStatusResult | undefined;
  errorOverride?: unknown;
  initialAuditOverride?: HrPayrollCloseHubAuditResult | null | undefined;
}

export function HrPayrollCloseHubPanel({
  orgSlug,
  legalEntities,
  selectedLegalEntityId,
  activeRunMonth,
  onSelectRun,
  onJumpToLocalAnchor,
  onScopeChange,
  dataOverride,
  aiStatusOverride,
  errorOverride,
  initialAuditOverride,
}: HrPayrollCloseHubPanelProps) {
  const uid = useId();
  const t = useTranslations('hrPayroll.closeHub');
  const f = useFormat();
  const lang = useLocale() === 'en' ? 'en' : 'vi';

  const currentMonth = vietnamToday().slice(0, 7);
  const initialMonth =
    dataOverride?.month ??
    (activeRunMonth && MONTH_RE.test(activeRunMonth) ? activeRunMonth : currentMonth);

  const [month, setMonth] = useState<string>(initialMonth);
  const [legalEntityId, setLegalEntityId] = useState<string>(
    selectedLegalEntityId ?? dataOverride?.legalEntityId ?? '',
  );
  const [activeGateId, setActiveGateId] = useState<HrPayrollCloseGateId | null>(null);

  useEffect(() => {
    if (activeRunMonth && MONTH_RE.test(activeRunMonth)) {
      setMonth(activeRunMonth);
    }
  }, [activeRunMonth]);

  useEffect(() => {
    if (selectedLegalEntityId !== undefined) {
      setLegalEntityId(selectedLegalEntityId);
    }
  }, [selectedLegalEntityId]);

  const effectiveLegalEntityId = legalEntityId;
  const scopeKey = `${month}:${effectiveLegalEntityId}:${lang}`;
  const scopeKeyRef = useRef(scopeKey);
  const auditReqRef = useRef(0);
  useEffect(() => {
    scopeKeyRef.current = scopeKey;
    auditReqRef.current += 1;
  }, [scopeKey]);

  const [auditState, setAuditState] = useState<{
    scopeKey: string;
    data: HrPayrollCloseHubAuditResult;
  } | null>(initialAuditOverride ? { scopeKey, data: initialAuditOverride } : null);

  const hubQ = useQuery({
    ...orpc.hr.payroll.closeHub.read.queryOptions({
      input: {
        month,
        ...(effectiveLegalEntityId ? { legalEntityId: effectiveLegalEntityId } : {}),
      },
    }),
    ...ONCE,
    gcTime: 0,
    enabled: dataOverride === undefined && errorOverride === undefined && MONTH_RE.test(month),
  });

  const aiStatusQ = useQuery({
    ...orpc.hr.payroll.closeHub.aiStatus.queryOptions({
      input: effectiveLegalEntityId ? { legalEntityId: effectiveLegalEntityId } : {},
    }),
    ...ONCE,
    gcTime: 0,
    enabled:
      aiStatusOverride === undefined &&
      dataOverride === undefined &&
      errorOverride === undefined,
  });

  const auditMut = useMutation({
    mutationFn: async (vars: {
      month: string;
      legalEntityId: string;
      lang: 'vi' | 'en';
      scopeKey: string;
      requestId: number;
    }) =>
      client.hr.payroll.closeHub.audit({
        month: vars.month,
        ...(vars.legalEntityId ? { legalEntityId: vars.legalEntityId } : {}),
        lang: vars.lang,
        withAi: true,
      }),
    onSuccess: (res, vars) => {
      if (vars.requestId !== auditReqRef.current || vars.scopeKey !== scopeKeyRef.current) return;
      setAuditState({ scopeKey: vars.scopeKey, data: res });
    },
  });

  const data = dataOverride ?? hubQ.data;
  const aiStatus = aiStatusOverride ?? aiStatusQ.data;
  const queryError = errorOverride ?? hubQ.error;
  const isPending =
    dataOverride === undefined && errorOverride === undefined && hubQ.isPending;

  useEffect(() => {
    onScopeChange?.({
      month,
      legalEntityId: effectiveLegalEntityId,
      runId: data?.gates.runApproval.runId ?? null,
    });
  }, [data?.gates.runApproval.runId, effectiveLegalEntityId, month, onScopeChange]);

  const auditResult =
    auditState && auditState.scopeKey === scopeKey ? auditState.data : null;
  const auditError =
    auditMut.error && auditMut.variables?.scopeKey === scopeKey ? auditMut.error : undefined;
  const auditingThisScope =
    auditMut.isPending && auditMut.variables?.scopeKey === scopeKey;

  const monthOptions = useMemo(
    () =>
      buildCloseHubMonthOptions(currentMonth, [
        activeRunMonth,
        month,
        dataOverride?.month,
      ]),
    [activeRunMonth, currentMonth, dataOverride?.month, month],
  );

  const entityOptions = legalEntities ?? [];

  const handleLocalStepJump = (step: HrPayrollCloseStep) => {
    if (!data) return;
    setActiveGateId(step.id);
    if (
      step.id === 'run_approval' &&
      data.gates.runApproval.runId &&
      onSelectRun
    ) {
      onSelectRun(data.gates.runApproval.runId);
    }
    if (onJumpToLocalAnchor) {
      onJumpToLocalAnchor(step.targetSectionAnchor);
      return;
    }
    if (typeof document !== 'undefined') {
      const id = step.targetSectionAnchor.replace(/^#/, '');
      scrollAndHighlightTarget(document.getElementById(id), { focus: true });
    }
  };

  const activeGate = data ? resolveActiveCloseGateId(data.steps, activeGateId) : null;

  return (
    <Card
      className="mb-6 block min-w-0 space-y-5 p-4 print:hidden"
      aria-labelledby={`${uid}-title`}
      data-testid="hr-payroll-close-hub-panel"
    >
      {/* Header & Controls */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id={`${uid}-title`} className="text-base font-semibold text-balance text-foreground">
              {t('title')}
            </h2>
            {data && (
              <Badge
                variant={OVERALL_BADGE_VARIANT[data.overallStatus]}
                data-testid="hr-payroll-close-hub-status"
              >
                {t(`overallStatuses.${data.overallStatus}`)}
              </Badge>
            )}
            {data?.legalEntityName && (
              <Badge variant="outline" className="h-auto max-w-full whitespace-normal text-left">
                {data.legalEntityName}
              </Badge>
            )}
          </div>
          <p className="text-xs text-subtle-foreground">{t('subtitle')}</p>
        </div>

        <div className="flex flex-wrap items-end gap-2.5">
          <div className="space-y-1">
            <Label htmlFor={`${uid}-month`}>{t('monthLabel')}</Label>
            <NativeSelect
              id={`${uid}-month`}
              value={month}
              className={`w-36 max-w-full ${PHONE_SELECT}`}
              onChange={(ev) => {
                auditReqRef.current += 1;
                setAuditState(null);
                setActiveGateId(null);
                auditMut.reset();
                setMonth(ev.target.value);
              }}
              data-testid="hr-payroll-close-hub-month"
            >
              {monthOptions.map((m) => (
                <NativeSelectOption key={m} value={m}>
                  {m}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>

          {entityOptions.length > 1 && (
            <div className="min-w-0 max-w-full space-y-1">
              <Label htmlFor={`${uid}-entity`}>{t('entityLabel')}</Label>
              <NativeSelect
                id={`${uid}-entity`}
                value={legalEntityId}
                className={`max-w-full ${PHONE_SELECT}`}
                onChange={(ev) => {
                  auditReqRef.current += 1;
                  setAuditState(null);
                  setActiveGateId(null);
                  auditMut.reset();
                  setLegalEntityId(ev.target.value);
                }}
                data-testid="hr-payroll-close-hub-entity"
              >
                <NativeSelectOption value="">{t('defaultEntity')}</NativeSelectOption>
                {entityOptions.map((ent) => (
                  <NativeSelectOption key={ent.id} value={ent.id}>
                    {ent.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}

          <Button
            type="button"
            variant="outline"
            size="sm"
            className={`${PHONE_TARGET} h-auto min-h-11 shrink-0 whitespace-normal`}
            loading={isPending || hubQ.isFetching}
            onClick={() => {
              auditReqRef.current += 1;
              setAuditState(null);
              auditMut.reset();
              void hubQ.refetch();
              void aiStatusQ.refetch();
            }}
            data-testid="hr-payroll-close-hub-refresh"
          >
            {t('refreshBtn')}
          </Button>
        </div>
      </div>

      {isPending && !data && <HrPayrollCloseHubSkeleton />}

      {Boolean(queryError) && (
        <div data-testid="hr-payroll-close-hub-error">
          <LoadError error={queryError} refetch={hubQ.refetch} isFetching={hubQ.isFetching} />
        </div>
      )}

      {data && (
        <>
          {/* Progress Bar & Summary Counts */}
          <div className="space-y-2 rounded-md bg-muted/30 p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-medium text-foreground tabular-nums">
                {t('progressSummary', {
                  completed: f.number(data.completedStagesCount),
                  pct: f.number(data.readinessPct),
                })}
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                {data.blockingCount > 0 && (
                  <Badge variant="destructive" className="tabular-nums">
                    {t('blockingCount', { count: f.number(data.blockingCount) })}
                  </Badge>
                )}
                {data.warningCount > 0 && (
                  <Badge variant="warning" className="tabular-nums">
                    {t('warningCount', { count: f.number(data.warningCount) })}
                  </Badge>
                )}
              </div>
            </div>
            <div
              role="progressbar"
              aria-label={t('progressAria')}
              aria-valuenow={data.readinessPct}
              aria-valuemin={0}
              aria-valuemax={100}
              className="h-2.5 w-full overflow-hidden rounded-full bg-muted"
              data-testid="hr-payroll-close-hub-progressbar"
            >
              <div
                className="h-full rounded-full bg-primary transition-[width] duration-300 ease-out motion-reduce:transition-none"
                style={{ width: `${Math.max(0, Math.min(100, data.readinessPct))}%` }}
              />
            </div>
          </div>

          {/* 4-Card Exact Decimal KPI Strip */}
          <div
            className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4"
            data-testid="hr-payroll-close-hub-kpis"
          >
            <div
              className="min-w-0 rounded-md bg-muted/30 p-3.5"
              data-testid="hr-payroll-close-hub-kpi-gross"
            >
              <p className="text-xs text-muted-foreground">{t('kpis.gross')}</p>
              <p className="mt-1 text-base font-semibold text-foreground tabular-nums">
                {f.money(data.gates.runApproval.totals.gross, 'VND')}
              </p>
              <p className="mt-1 text-xs text-muted-foreground tabular-nums">
                {t('kpis.headcountMeta', {
                  count: f.number(data.gates.runApproval.headcount),
                  state: t(`runStates.${data.gates.runApproval.runState}`),
                })}
              </p>
            </div>

            <div
              className="min-w-0 rounded-md bg-muted/30 p-3.5"
              data-testid="hr-payroll-close-hub-kpi-net"
            >
              <p className="text-xs text-muted-foreground">{t('kpis.net')}</p>
              <p className="mt-1 text-base font-semibold text-foreground tabular-nums">
                {f.money(data.gates.runApproval.totals.net, 'VND')}
              </p>
              <p className="mt-1 text-xs text-muted-foreground tabular-nums">
                {t('kpis.deductionsMeta', {
                  ins: f.money(data.gates.runApproval.totals.employeeInsurance, 'VND'),
                  pit: f.money(data.gates.runApproval.totals.pit, 'VND'),
                })}
              </p>
            </div>

            <div
              className="min-w-0 rounded-md bg-muted/30 p-3.5"
              data-testid="hr-payroll-close-hub-kpi-employer-cost"
            >
              <p className="text-xs text-muted-foreground">{t('kpis.employerCost')}</p>
              <p className="mt-1 text-base font-semibold text-foreground tabular-nums">
                {f.money(data.gates.runApproval.totals.employerCost, 'VND')}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">{t('kpis.employerCostMeta')}</p>
            </div>

            <div
              className="min-w-0 rounded-md bg-muted/30 p-3.5"
              data-testid="hr-payroll-close-hub-kpi-deltas"
            >
              <p className="text-xs text-muted-foreground">{t('kpis.deltas')}</p>
              <p
                className={`mt-1 text-sm font-semibold tabular-nums ${deltaToneClass(data.gates.glReconcile.glTotalDelta)}`}
              >
                {t('kpis.glDeltaLine', {
                  delta: formatSignedVndDelta(data.gates.glReconcile.glTotalDelta, f.money),
                })}
              </p>
              <p
                className={`mt-0.5 text-sm font-semibold tabular-nums ${deltaToneClass(data.gates.bhxhC12.c12TotalDelta)}`}
              >
                {t('kpis.c12DeltaLine', {
                  delta: formatSignedVndDelta(data.gates.bhxhC12.c12TotalDelta, f.money),
                })}
              </p>
            </div>
          </div>

          {/* 6-Step Close Checklist */}
          <section
            className="min-w-0 space-y-3"
            aria-labelledby={`${uid}-steps-heading`}
            data-testid="hr-payroll-close-hub-steps"
          >
            <h3 id={`${uid}-steps-heading`} className="text-sm font-semibold text-balance text-foreground">
              {t('stepsSectionTitle')}
            </h3>

            <ol className="grid min-w-0 grid-cols-1 gap-3 lg:grid-cols-2">
              {data.steps.map((step, index) => {
                const metrics = buildStepMetrics(step.id, data, t, f);
                const actionLabel = resolveStepActionLabel(step, data, t);
                const isLocalRoute = step.targetRoute === '/hr/payroll';
                const crossRouteHref = buildCrossRouteHref(
                  orgSlug,
                  step.targetRoute,
                  step.targetSectionAnchor,
                );
                const isActiveGate = activeGate === step.id;

                return (
                  <li
                    key={step.id}
                    data-active-gate={isActiveGate ? 'true' : undefined}
                    className={cn(
                      'flex min-w-0 flex-col justify-between gap-3 rounded-md p-3.5 motion-safe:transition-[background-color,box-shadow] motion-safe:duration-200',
                      isActiveGate ? 'bg-primary/5 ring-2 ring-primary/40' : 'bg-muted/25',
                    )}
                    data-testid={`hr-payroll-close-hub-step-${step.id}`}
                  >
                    <div className="min-w-0 space-y-2.5">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0 flex-1 space-y-1">
                          <span className="sr-only">
                            {t('stepOrder', { index: f.number(index + 1) })}
                          </span>
                          <h4 className="text-sm font-semibold text-balance text-foreground">
                            {t(`steps.${step.id}.title`)}
                          </h4>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge
                            variant={STEP_BADGE_VARIANT[step.status]}
                            data-testid={`hr-payroll-close-hub-step-status-${step.id}`}
                          >
                            {t(`stepStatuses.${step.status}`)}
                          </Badge>
                          {step.blockingCount > 0 && (
                            <Badge variant="destructive" className="tabular-nums">
                              {t('stepBlocking', { count: f.number(step.blockingCount) })}
                            </Badge>
                          )}
                          {step.warningCount > 0 && (
                            <Badge variant="warning" className="tabular-nums">
                              {t('stepWarning', { count: f.number(step.warningCount) })}
                            </Badge>
                          )}
                        </div>
                      </div>

                      <div className="flex flex-wrap gap-1.5">
                        {metrics.map((m) => (
                          <span
                            key={m.key}
                            className={`inline-flex max-w-full items-center rounded-md border px-2 py-0.5 text-xs tabular-nums ${metricToneClass(m.tone)}`}
                          >
                            {m.label}
                          </span>
                        ))}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border/60 pt-2.5">
                      {isLocalRoute ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className={`${PHONE_TARGET} h-auto min-h-11 max-w-full whitespace-normal text-left`}
                          onClick={() => handleLocalStepJump(step)}
                          data-testid={`hr-payroll-close-hub-step-action-${step.id}`}
                        >
                          {actionLabel}
                        </Button>
                      ) : (
                        <a
                          href={crossRouteHref}
                          onClick={() => setActiveGateId(step.id)}
                          className={buttonVariants({
                            variant: 'outline',
                            size: 'sm',
                            className: `${PHONE_TARGET} h-auto min-h-11 max-w-full whitespace-normal text-left`,
                          })}
                          data-testid={`hr-payroll-close-hub-step-action-${step.id}`}
                        >
                          {actionLabel}
                        </a>
                      )}
                    </div>
                  </li>
                );
              })}
            </ol>
          </section>

          {/* Inline Zero-PII Ly Pre-Disbursement Auditor */}
          <section
            className="min-w-0 space-y-3 border-t border-border pt-4 [content-visibility:auto] [contain-intrinsic-size:auto_220px]"
            aria-labelledby={`${uid}-ly-heading`}
            data-testid="hr-payroll-close-hub-ly"
          >
            <div className="flex flex-wrap items-start justify-between gap-3 rounded-md bg-muted/30 p-3.5">
              <div className="min-w-0 flex-1 space-y-1.5">
                <h3 id={`${uid}-ly-heading`} className="text-sm font-semibold text-balance text-foreground">
                  {t('ly.title')}
                </h3>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge
                    variant="outline"
                    className="h-auto max-w-full whitespace-normal py-1 text-left"
                    data-testid="hr-payroll-close-hub-privacy-badge"
                  >
                    {t('ly.privacyBadge')}
                  </Badge>
                </div>
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="hr-payroll-close-hub-human-notice"
                >
                  {t('ly.humanNotice')}
                </p>
              </div>

              <Button
                type="button"
                size="sm"
                className={`${PHONE_TARGET} h-auto min-h-11 max-w-full shrink-0 whitespace-normal text-left`}
                loading={auditingThisScope}
                disabled={auditingThisScope}
                onClick={() => {
                  const requestId = ++auditReqRef.current;
                  auditMut.mutate({
                    month,
                    legalEntityId: effectiveLegalEntityId,
                    lang,
                    scopeKey,
                    requestId,
                  });
                }}
                data-testid="hr-payroll-close-hub-ly-audit"
              >
                {auditingThisScope ? t('ly.auditingBtn') : t('ly.auditBtn')}
              </Button>
            </div>

            {aiStatus && (aiStatus.aiStopped || aiStatus.aiBudgetSpent) && (
              <p
                className="rounded-md border border-warning/30 bg-warning/10 p-2 text-xs text-foreground"
                data-testid="hr-payroll-close-hub-ai-status-notice"
              >
                {aiStatus.aiStopped ? t('ly.aiStoppedHint') : t('ly.aiBudgetHint')}
              </p>
            )}

            {auditError && (
              <div data-testid="hr-payroll-close-hub-ly-error">
                <ErrorText>{errorMessage(auditError)}</ErrorText>
              </div>
            )}

            {auditResult && (
              <div
                className="space-y-2.5 rounded-md bg-muted/30 p-3.5 text-sm"
                data-testid="hr-payroll-close-hub-ly-result"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-foreground">
                    {t('ly.resultHeading')}
                  </span>
                  <Badge
                    variant={aiModeBadgeVariant(auditResult.ai)}
                    data-testid="hr-payroll-close-hub-ly-mode"
                  >
                    {t(`ly.aiModes.${auditResult.ai}`)}
                  </Badge>
                </div>

                {auditResult.ai !== 'used' ? (
                  <Alert data-testid="hr-payroll-close-hub-ly-fallback-banner">
                    <AlertTitle>{t('ly.fallbackTitle')}</AlertTitle>
                    <AlertDescription>
                      {auditResult.deterministicSummary || auditResult.summary}
                    </AlertDescription>
                  </Alert>
                ) : (
                  <p className="text-sm text-foreground">{auditResult.summary}</p>
                )}

                {auditResult.highlights.length > 0 && (
                  <div>
                    <p className="text-xs font-medium text-foreground">{t('ly.highlightsTitle')}</p>
                    <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs text-muted-foreground">
                      {auditResult.highlights.map((item, idx) => (
                        <li key={`${idx}-${item}`}>{item}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {auditResult.nextActions.length > 0 && (
                  <div>
                    <p className="text-xs font-medium text-foreground">
                      {t('ly.nextActionsTitle')}
                    </p>
                    <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs text-muted-foreground">
                      {auditResult.nextActions.map((nextItem, idx) => (
                        <li key={`${idx}-${nextItem}`}>{nextItem}</li>
                      ))}
                    </ul>
                  </div>
                )}

                <p className="text-xs text-muted-foreground">{t('ly.disclaimer')}</p>
              </div>
            )}
          </section>
        </>
      )}
    </Card>
  );
}
