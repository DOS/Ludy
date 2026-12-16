// SPDX-License-Identifier: AGPL-3.0-only
// Stage 27 (S27-1, #8650): 1-Click Offboarding Settlement Hub & Inline Metered Ly Blocker Explainer.
import { useMutation, useQuery } from '@tanstack/react-query';
import { startTransition, useDeferredValue, useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  vietnamToday,
  type HrOffboardingBlockerCode,
  type HrOffboardingCert03Readiness,
  type HrOffboardingD02Readiness,
  type HrOffboardingExplainBlockersResult,
  type HrOffboardingHubAiState,
  type HrOffboardingHubEmployeeRow,
  type HrOffboardingSettlementHubResult,
  type LegalEntity,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { DataTable, Empty, ErrorText, MoneyText, Notice } from '../ui.tsx';
import { HrHubSkeleton } from './hr-skeletons.tsx';
import { useFormat } from '../../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCurrentOrg } from '../../lib/http-fetch.ts';
import { toast } from '../../lib/toast.ts';
import { PHONE_TARGET } from '../../lib/touch-target.ts';
import { todayPath } from '../../lib/today.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const NUM = 'text-right font-sans tabular-nums whitespace-nowrap';
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const PHONE_SELECT = 'min-h-11 [&_select]:min-h-11';

function isForbiddenError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const rec = error as { status?: unknown; code?: unknown; data?: { code?: unknown } };
  return rec.status === 403 || rec.code === 'FORBIDDEN' || rec.data?.code === 'FORBIDDEN';
}

function aiBadgeVariant(state: HrOffboardingHubAiState): 'brand' | 'warning' | 'secondary' {
  if (state === 'used') return 'brand';
  if (state === 'over_budget') return 'warning';
  return 'secondary';
}

function cert03BadgeVariant(
  status: HrOffboardingCert03Readiness,
): 'success' | 'secondary' | 'warning' {
  if (status === 'issued') return 'success';
  if (status === 'eligible') return 'secondary';
  return 'warning';
}

function d02BadgeVariant(
  status: HrOffboardingD02Readiness,
): 'success' | 'secondary' | 'warning' {
  if (status === 'reported') return 'success';
  if (status === 'ready') return 'secondary';
  return 'warning';
}

function blockerBadgeVariant(code: HrOffboardingBlockerCode): 'destructive' | 'warning' | 'secondary' {
  if (
    code === 'unreturned_assets' ||
    code === 'open_salary_advances' ||
    code === 'missing_tax_code' ||
    code === 'missing_insurance_no'
  ) {
    return 'warning';
  }
  if (code === 'pending_tasks' || code === 'settlement_not_synced') return 'secondary';
  return 'destructive';
}

function formatNetVnd(
  formatMoney: (value: string | null | undefined, currency?: string) => string,
  amount: string,
): string {
  const dec = money(amount);
  if (dec.isZero()) return formatMoney('0', 'VND');
  const absFormatted = formatMoney(dec.abs().toFixed(), 'VND');
  return dec.isNegative() ? `-${absFormatted}` : absFormatted;
}

export function HrOffboardingHubPanel({
  entities,
  orgSlug,
  initialMonth,
  dataOverride,
  errorOverride,
  initialExplainOverride,
  onInspectEmployee,
}: {
  entities?: readonly Pick<LegalEntity, 'id' | 'name'>[] | undefined;
  orgSlug?: string | undefined;
  initialMonth?: string | undefined;
  dataOverride?: HrOffboardingSettlementHubResult | undefined;
  errorOverride?: unknown;
  initialExplainOverride?: HrOffboardingExplainBlockersResult | null | undefined;
  onInspectEmployee?: ((employeeId: string) => void) | undefined;
}) {
  const t = useTranslations('hrEmployees.offboardingHub');
  const lang = useLocale() === 'en' ? 'en' : 'vi';
  const f = useFormat();

  const pathOrgSlug =
    typeof globalThis.location?.pathname === 'string'
      ? (globalThis.location.pathname.match(/^(?:\/o)?\/([^/]+)/)?.[1] ?? '')
      : '';
  const activeSlug = orgSlug || getCurrentOrg() || pathOrgSlug;

  const defaultMonth =
    initialMonth && MONTH_RE.test(initialMonth) ? initialMonth : vietnamToday().slice(0, 7);
  const [month, setMonth] = useState(defaultMonth);
  const [legalEntityId, setLegalEntityId] = useState('');
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  const validMonth = MONTH_RE.test(month);
  const deferredMonth = useDeferredValue(month);
  const validDeferredMonth = MONTH_RE.test(deferredMonth);
  const scopeKey = `${activeSlug}:${month}:${legalEntityId}`;
  const scopeKeyRef = useRef(scopeKey);
  const explainReqRef = useRef(0);

  const [explainState, setExplainState] = useState<{
    scopeKey: string;
    data: HrOffboardingExplainBlockersResult;
  } | null>(initialExplainOverride ? { scopeKey, data: initialExplainOverride } : null);

  useEffect(() => {
    scopeKeyRef.current = scopeKey;
  }, [scopeKey]);

  useEffect(() => {
    if (initialMonth && MONTH_RE.test(initialMonth)) {
      setMonth(initialMonth);
    }
  }, [initialMonth]);

  const hubQuery = useQuery({
    ...orpc.hr.offboarding.settlementHub.queryOptions({
      input: {
        month: validDeferredMonth ? deferredMonth : defaultMonth,
        ...(legalEntityId ? { legalEntityId } : {}),
      },
    }),
    enabled: dataOverride === undefined && errorOverride === undefined && validDeferredMonth,
    ...ONCE,
  });

  const explainMut = useMutation({
    mutationFn: async (vars: {
      month: string;
      legalEntityId: string;
      lang: 'vi' | 'en';
      scopeKey: string;
      requestId: number;
    }) =>
      client.hr.offboarding.explainBlockers({
        month: vars.month,
        ...(vars.legalEntityId ? { legalEntityId: vars.legalEntityId } : {}),
        lang: vars.lang,
        withAi: true,
      }),
    onSuccess: (res, vars) => {
      if (vars.requestId !== explainReqRef.current || vars.scopeKey !== scopeKeyRef.current) return;
      setExplainState({ scopeKey: vars.scopeKey, data: res });
      toast(t('explainReadyToast'));
    },
    onError: (err, vars) => {
      if (vars.scopeKey !== scopeKeyRef.current) return;
      toast(errorMessage(err), 'error');
    },
  });

  const remindMut = useMutation({
    onMutate: () => setActionNotice(null),
    mutationFn: (employeeId: string) =>
      client.hr.offboarding.clearanceRemind({ employeeId, targets: 'both' }),
    onSuccess: async (res) => {
      const msg = t('remindNotice', {
        queued: f.number(res.queuedCount),
        deduplicated: f.number(res.deduplicatedCount),
        skipped: f.number(res.skippedNoOptInCount),
      });
      setActionNotice(msg);
      const invalidation = queryClient.invalidateQueries({ queryKey: orpc.hr.offboarding.key() });
      toast(msg, 'success', { holdUntil: invalidation });
      await invalidation;
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });

  const syncMut = useMutation({
    onMutate: () => setActionNotice(null),
    mutationFn: (row: HrOffboardingHubEmployeeRow) =>
      client.hr.offboarding.syncFinalSettlement({
        employeeId: row.employeeId,
        ...(row.payrollRunId ? { payrollRunId: row.payrollRunId } : {}),
        endedOn: row.endedOn ?? row.asOfDate,
        includeUnusedLeave: true,
        includeSeverance: true,
      }),
    onSuccess: async (res) => {
      const msg = t('syncNotice', {
        month: res.month,
        amount: f.money(res.syncedTotalAmount, 'VND'),
      });
      setActionNotice(msg);
      const invalidation = queryClient.invalidateQueries({ queryKey: orpc.hr.key() });
      toast(msg, 'success', { holdUntil: invalidation });
      await invalidation;
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });

  const data = dataOverride ?? hubQuery.data;
  const queryError = errorOverride ?? hubQuery.error;
  const explainError =
    explainMut.error && explainMut.variables?.scopeKey === scopeKey ? explainMut.error : undefined;
  const explainResult =
    explainState && explainState.scopeKey === scopeKey ? explainState.data : null;
  const isPending = dataOverride === undefined && errorOverride === undefined && hubQuery.isPending;
  const entityOptions = entities ?? [];

  if (
    dataOverride === undefined &&
    queryError &&
    isForbiddenError(queryError) &&
    !legalEntityId &&
    entityOptions.length <= 1
  ) {
    return null;
  }

  const declarationsHref = activeSlug
    ? todayPath(activeSlug, '/hr/declarations')
    : '/hr/declarations';

  const taxBhxhPendingCount = data
    ? data.totals.cert03MissingTaxCodeCount + data.totals.d02NeedsInsuranceNoCount
    : 0;

  return (
    <Card
      id="hr-offboarding-hub"
      className="block space-y-4 p-4 print:hidden"
      data-testid="hr-offboarding-hub-panel"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
          <p className="mt-1 text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>
        <a
          href={declarationsHref}
          className={buttonVariants({
            variant: 'outline',
            size: 'sm',
            className: `${PHONE_TARGET} max-w-full max-sm:h-auto max-sm:whitespace-normal`,
          })}
          data-testid="hr-offboarding-hub-declarations-link"
        >
          {t('openDeclarations')}
        </a>
      </div>

      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1">
          <Label htmlFor="hr-offboarding-hub-month">{t('monthLabel')}</Label>
          <Input
            id="hr-offboarding-hub-month"
            type="month"
            value={month}
            onChange={(e) => {
              setMonth(e.target.value);
              setExplainState(null);
              setActionNotice(null);
            }}
            className={`${PHONE_TARGET} min-h-11 tabular-nums`}
            data-testid="hr-offboarding-hub-month"
          />
        </div>

        {entityOptions.length > 1 && (
          <div className="min-w-0 max-w-full space-y-1">
            <Label htmlFor="hr-offboarding-hub-entity">{t('entityLabel')}</Label>
            <NativeSelect
              id="hr-offboarding-hub-entity"
              value={legalEntityId}
              onChange={(e) => {
                const nextEntity = e.target.value;
                startTransition(() => {
                  setLegalEntityId(nextEntity);
                  setExplainState(null);
                  setActionNotice(null);
                });
              }}
              className={`max-w-full ${PHONE_SELECT}`}
              data-testid="hr-offboarding-hub-entity"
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
          className={`${PHONE_TARGET} min-h-11 max-w-full max-sm:h-auto max-sm:whitespace-normal`}
          loading={isPending || hubQuery.isFetching}
          disabled={!validMonth}
          onClick={() => {
            explainReqRef.current += 1;
            setExplainState(null);
            explainMut.reset();
            setActionNotice(null);
            void hubQuery.refetch();
          }}
          data-testid="hr-offboarding-hub-refresh-btn"
        >
          {t('refreshBtn')}
        </Button>

        <Button
          type="button"
          className={`${PHONE_TARGET} min-h-11 max-w-full max-sm:h-auto max-sm:whitespace-normal`}
          loading={explainMut.isPending}
          disabled={!validMonth || isPending || !data}
          onClick={() => {
            const requestId = ++explainReqRef.current;
            explainMut.mutate({
              month,
              legalEntityId,
              lang,
              scopeKey,
              requestId,
            });
          }}
          data-testid="hr-offboarding-hub-explain-btn"
        >
          {explainMut.isPending ? t('explainingBtn') : t('explainBtn')}
        </Button>
      </div>

      {Boolean(queryError) && (
        <div role="alert" data-testid="hr-offboarding-hub-error">
          <ErrorText>{errorMessage(queryError)}</ErrorText>
        </div>
      )}
      {explainError && (
        <div role="alert" data-testid="hr-offboarding-hub-explain-error">
          <ErrorText>{errorMessage(explainError)}</ErrorText>
        </div>
      )}
      {remindMut.error && (
        <div role="alert" data-testid="hr-offboarding-hub-action-error">
          <ErrorText>{errorMessage(remindMut.error)}</ErrorText>
        </div>
      )}
      {syncMut.error && (
        <div role="alert" data-testid="hr-offboarding-hub-sync-error">
          <ErrorText>{errorMessage(syncMut.error)}</ErrorText>
        </div>
      )}
      {actionNotice && (
        <div data-testid="hr-offboarding-hub-action-notice">
          <Notice>{actionNotice}</Notice>
        </div>
      )}

      {isPending && !data && (
        <HrHubSkeleton
          columns={7}
          rows={3}
          hasReadinessBanner
          hasToolbar={false}
          testId="hr-offboarding-hub-skeleton"
        />
      )}

      {data && (
        <div className="space-y-4">
          <div
            className="flex flex-wrap items-center gap-2 rounded-lg bg-muted/30 p-3 text-xs"
            data-testid="hr-offboarding-hub-readiness-banner"
          >
            <Badge variant="secondary" data-testid="hr-offboarding-hub-cert03-badge">
              {t('cert03Summary', {
                issued: f.number(data.totals.cert03IssuedCount),
                eligible: f.number(data.totals.cert03EligibleCount),
                missing: f.number(data.totals.cert03MissingTaxCodeCount),
              })}
            </Badge>
            <Badge variant="secondary" data-testid="hr-offboarding-hub-d02-badge">
              {t('d02Summary', {
                ready: f.number(data.totals.d02ReadyCount),
                missing: f.number(data.totals.d02NeedsInsuranceNoCount),
                reported: f.number(data.totals.d02ReportedCount),
              })}
            </Badge>
            {data.totals.erasedCount > 0 && (
              <Badge variant="outline">
                {t('erasedBadge', { count: f.number(data.totals.erasedCount) })}
              </Badge>
            )}
          </div>

          <StatStrip columns={4}>
            <StatCard
              density="compact"
              label={t('kpi.departingCount')}
              value={<span className="tabular-nums">{f.number(data.totals.employeeCount)}</span>}
              data-testid="hr-offboarding-hub-kpi-count"
            />
            <StatCard
              density="compact"
              label={t('kpi.totalNetPayable')}
              value={<MoneyText>{formatNetVnd(f.money, data.totals.totalNetPayable)}</MoneyText>}
              data-testid="hr-offboarding-hub-kpi-net"
            />
            <StatCard
              density="compact"
              label={t('kpi.blockedEmployees')}
              value={<span className="tabular-nums">{f.number(data.totals.blockedCount)}</span>}
              data-testid="hr-offboarding-hub-kpi-blocked"
            />
            <StatCard
              density="compact"
              label={t('kpi.complianceMissing')}
              value={<span className="tabular-nums">{f.number(taxBhxhPendingCount)}</span>}
              data-testid="hr-offboarding-hub-kpi-compliance"
            />
          </StatStrip>

          {data.employees.length === 0 ? (
            <Empty title={t('emptyTitle')} hint={t('emptyHint')} compact />
          ) : (
            <div data-testid="hr-offboarding-hub-table">
              <DataTable
                stacked
                head={[
                  t('cols.employee'),
                  t('cols.finalPayNet'),
                  t('cols.leavePayout'),
                  t('cols.severance'),
                  t('cols.advanceClawback'),
                  t('cols.totalNetPayable'),
                  t('cols.blockersAndDocs'),
                  '',
                ]}
                numeric={[1, 2, 3, 4, 5]}
              >
                {data.employees.map((row) => {
                  const canSyncDraft =
                    row.payrollRunStatus === 'draft' &&
                    !row.settlementSynced &&
                    (row.endedOn !== null || row.asOfDate.slice(0, 7) === data.month) &&
                    (money(row.leavePayoutEstimate).gt(0) || money(row.severanceEstimate).gt(0));
                  const inspectHref = activeSlug
                    ? todayPath(
                        activeSlug,
                        `/hr/employees?employeeId=${encodeURIComponent(row.employeeId)}&tab=offboarding`,
                      )
                    : `/hr/employees?employeeId=${encodeURIComponent(row.employeeId)}&tab=offboarding`;

                  return (
                    <TableRow
                      key={row.employeeId}
                      data-testid={`hr-offboarding-hub-row-${row.employeeId}`}
                    >
                      <TableCell data-label={t('cols.employee')}>
                        <div className="space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5 font-medium">
                            <span>{row.displayName}</span>
                            <Badge variant={row.employeeStatus === 'ended' ? 'secondary' : 'outline'}>
                              {t(`empStatus.${row.employeeStatus}`)}
                            </Badge>
                          </div>
                          <p className="text-xs text-muted-foreground tabular-nums">
                            {[row.departmentName, row.jobTitle].filter(Boolean).join(' - ') || t('noDept')}
                            {row.endedOn ? ` | ${t('endedOnLabel', { date: f.date(row.endedOn) })}` : ''}
                          </p>
                        </div>
                      </TableCell>
                      <TableCell data-label={t('cols.finalPayNet')} className={NUM}>
                        <MoneyText>{formatNetVnd(f.money, row.estimatedFinalPayNet)}</MoneyText>
                      </TableCell>
                      <TableCell data-label={t('cols.leavePayout')} className={NUM}>
                        <div className="space-y-0.5">
                          <MoneyText>{f.money(row.leavePayoutEstimate, 'VND')}</MoneyText>
                          <p className="text-xs text-muted-foreground tabular-nums">
                            {t('leaveDaysUnit', { days: row.unusedLeaveDays })}
                          </p>
                        </div>
                      </TableCell>
                      <TableCell data-label={t('cols.severance')} className={NUM}>
                        <MoneyText>{f.money(row.severanceEstimate, 'VND')}</MoneyText>
                      </TableCell>
                      <TableCell data-label={t('cols.advanceClawback')} className={NUM}>
                        <MoneyText>{f.money(row.openAdvanceClawbackTotal, 'VND')}</MoneyText>
                      </TableCell>
                      <TableCell data-label={t('cols.totalNetPayable')} className={`${NUM} font-semibold`}>
                        <MoneyText>{formatNetVnd(f.money, row.totalNetPayable)}</MoneyText>
                      </TableCell>
                      <TableCell data-label={t('cols.blockersAndDocs')}>
                        <div className="flex flex-wrap gap-1">
                          <Badge variant={cert03BadgeVariant(row.cert03Readiness)}>
                            {t(`cert03.${row.cert03Readiness}`)}
                          </Badge>
                          <Badge variant={d02BadgeVariant(row.d02DecreaseReadiness)}>
                            {t(`d02.${row.d02DecreaseReadiness}`)}
                          </Badge>
                          {row.blockers.length === 0 ? (
                            <Badge variant="success">{t('readyBadge')}</Badge>
                          ) : (
                            row.blockers.map((code) => (
                              <Badge key={code} variant={blockerBadgeVariant(code)}>
                                {t(`blockers.${code}`)}
                              </Badge>
                            ))
                          )}
                        </div>
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                          {canSyncDraft && (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className={`${PHONE_TARGET} min-h-11`}
                              loading={syncMut.isPending}
                              onClick={() => syncMut.mutate(row)}
                              data-testid={`hr-offboarding-hub-sync-${row.employeeId}`}
                            >
                              {t('syncDraftBtn')}
                            </Button>
                          )}
                          {row.blockingItemsCount > 0 && (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className={`${PHONE_TARGET} min-h-11`}
                              loading={remindMut.isPending}
                              onClick={() => remindMut.mutate(row.employeeId)}
                              data-testid={`hr-offboarding-hub-remind-${row.employeeId}`}
                            >
                              {t('remindBtn')}
                            </Button>
                          )}
                          {onInspectEmployee ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className={`${PHONE_TARGET} min-h-11`}
                              onClick={() => onInspectEmployee(row.employeeId)}
                              data-testid={`hr-offboarding-hub-inspect-${row.employeeId}`}
                            >
                              {t('inspectBtn')}
                            </Button>
                          ) : (
                            <a
                              href={inspectHref}
                              className={buttonVariants({
                                variant: 'ghost',
                                size: 'sm',
                                className: `${PHONE_TARGET} min-h-11`,
                              })}
                              data-testid={`hr-offboarding-hub-inspect-${row.employeeId}`}
                            >
                              {t('inspectBtn')}
                            </a>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </DataTable>
            </div>
          )}

          {explainResult && (
            <div
              className="space-y-3 rounded-lg bg-muted/30 p-4"
              data-testid="hr-offboarding-hub-explain-box"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-foreground">{t('ai.heading')}</h3>
                <Badge variant={aiBadgeVariant(explainResult.ai)}>
                  {t(`ai.states.${explainResult.ai}`)}
                </Badge>
              </div>
              <p className="text-sm text-foreground">{explainResult.summary}</p>
              {explainResult.highlights.length > 0 && (
                <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
                  {explainResult.highlights.map((item, idx) => (
                    <li key={`${idx}-${item}`}>{item}</li>
                  ))}
                </ul>
              )}
              {explainResult.nextActions.length > 0 && (
                <div>
                  <p className="mb-1 text-xs font-medium text-foreground">{t('ai.nextActions')}</p>
                  <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
                    {explainResult.nextActions.map((act, idx) => (
                      <li key={`${idx}-${act}`}>{act}</li>
                    ))}
                  </ul>
                </div>
              )}
              <p className="text-xs text-muted-foreground">{t('ai.advisoryInfo')}</p>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
