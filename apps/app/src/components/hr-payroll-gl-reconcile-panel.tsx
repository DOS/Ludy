// SPDX-License-Identifier: AGPL-3.0-only
// Stage 24 (S24-1, #8527): Payroll-to-GL Reconciliation (334/338x/3335/141),
// 05/KK-TNCN <-> 3335 PIT tie-out, and inline metered Ly AI variance explainer on /hr/declarations.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  vietnamToday,
  type HrGlReconcileAccountKind,
  type HrGlReconcileAccountStatus,
  type HrGlReconcileAiState,
  type HrGlReconcilePitStatus,
  type HrPayrollGlReconcileExplainResult,
  type HrPayrollGlReconcileResult,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { Alert } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { HrHubSkeleton } from './hr/hr-skeletons.tsx';
import { CodeText, DataTable, Empty, ErrorText, LoadError, MoneyText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, clientForOrg, errorMessage } from '../lib/api.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const NUM = 'text-right font-sans tabular-nums whitespace-nowrap';
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

function statusBadgeVariant(
  status: HrGlReconcileAccountStatus | HrGlReconcilePitStatus,
): 'success' | 'warning' | 'destructive' | 'secondary' | 'outline' {
  if (status === 'matched') return 'success';
  if (status === 'partial_payment') return 'warning';
  if (status === 'mismatch') return 'destructive';
  if (status === 'unposted') return 'secondary';
  return 'outline';
}

function aiBadgeVariant(state: HrGlReconcileAiState): 'brand' | 'warning' | 'secondary' {
  if (state === 'used') return 'brand';
  if (state === 'over_budget') return 'warning';
  return 'secondary';
}

function formatSignedVnd(
  formatMoney: (value: string | null | undefined, currency?: string) => string,
  amount: string,
): string {
  const dec = money(amount);
  if (dec.isZero()) return formatMoney('0', 'VND');
  const absFormatted = formatMoney(dec.abs().toFixed(), 'VND');
  return dec.isNegative() ? `-${absFormatted}` : `+${absFormatted}`;
}

type AccountKindMessageKey =
  | 'accountKinds.wages'
  | 'accountKinds.social_insurance'
  | 'accountKinds.health_insurance'
  | 'accountKinds.unemployment_insurance'
  | 'accountKinds.union_fee'
  | 'accountKinds.pit'
  | 'accountKinds.advance_recovery';

function accountKindKey(kind: HrGlReconcileAccountKind): AccountKindMessageKey {
  switch (kind) {
    case 'wages':
      return 'accountKinds.wages';
    case 'social_insurance':
      return 'accountKinds.social_insurance';
    case 'health_insurance':
      return 'accountKinds.health_insurance';
    case 'unemployment_insurance':
      return 'accountKinds.unemployment_insurance';
    case 'union_fee':
      return 'accountKinds.union_fee';
    case 'pit':
      return 'accountKinds.pit';
    case 'advance_recovery':
      return 'accountKinds.advance_recovery';
  }
}

export function HrPayrollGlReconcilePanel({
  orgSlug,
  initialMonth,
  autoFocus = false,
  dataOverride,
  errorOverride,
  initialExplainOverride,
}: {
  orgSlug: string;
  initialMonth?: string | undefined;
  autoFocus?: boolean | undefined;
  dataOverride?: HrPayrollGlReconcileResult | undefined;
  errorOverride?: unknown;
  initialExplainOverride?: HrPayrollGlReconcileExplainResult | null | undefined;
}) {
  const t = useTranslations('hrDeclarations.glReconcile');
  const lang = useLocale() === 'en' ? 'en' : 'vi';
  const f = useFormat();
  const api = orgSlug ? clientForOrg(orgSlug) : client;

  const defaultMonth =
    initialMonth && MONTH_RE.test(initialMonth) ? initialMonth : vietnamToday().slice(0, 7);
  const [month, setMonth] = useState(defaultMonth);
  const [legalEntityId, setLegalEntityId] = useState('');

  const validMonth = MONTH_RE.test(month);
  const scopeKey = `${orgSlug}:${month}:${legalEntityId}`;
  const scopeKeyRef = useRef(scopeKey);
  const readReqRef = useRef(0);
  const explainReqRef = useRef(0);
  const panelRef = useRef<HTMLDivElement>(null);

  const [loadedState, setLoadedState] = useState<{
    scopeKey: string;
    data: HrPayrollGlReconcileResult;
  } | null>(dataOverride ? { scopeKey, data: dataOverride } : null);
  const [explainState, setExplainState] = useState<{
    scopeKey: string;
    data: HrPayrollGlReconcileExplainResult;
  } | null>(initialExplainOverride ? { scopeKey, data: initialExplainOverride } : null);

  useEffect(() => {
    scopeKeyRef.current = scopeKey;
  }, [scopeKey]);

  useEffect(() => {
    if (initialMonth && MONTH_RE.test(initialMonth)) {
      setMonth(initialMonth);
    }
  }, [initialMonth]);

  useEffect(() => {
    if (autoFocus && panelRef.current) {
      panelRef.current.focus({ preventScroll: false });
    }
  }, [autoFocus]);

  const entitiesQ = useQuery({
    queryKey: ['legalEntities', 'list', orgSlug],
    queryFn: () => api.legalEntities.list(),
    enabled: dataOverride === undefined && errorOverride === undefined,
    staleTime: 30_000,
    retry: false,
  });

  const readMut = useMutation({
    mutationFn: async (vars: { month: string; legalEntityId: string; scopeKey: string; requestId: number }) =>
      api.hr.payroll.glReconcile.read({
        month: vars.month,
        ...(vars.legalEntityId ? { legalEntityId: vars.legalEntityId } : {}),
      }),
    onSuccess: (res, vars) => {
      if (vars.requestId !== readReqRef.current || vars.scopeKey !== scopeKeyRef.current) return;
      setLoadedState({ scopeKey: vars.scopeKey, data: res });
    },
  });

  const explainMut = useMutation({
    mutationFn: async (vars: {
      month: string;
      legalEntityId: string;
      lang: 'vi' | 'en';
      scopeKey: string;
      requestId: number;
    }) =>
      api.hr.payroll.glReconcile.explain({
        month: vars.month,
        ...(vars.legalEntityId ? { legalEntityId: vars.legalEntityId } : {}),
        lang: vars.lang,
        withAi: true,
      }),
    onSuccess: (res, vars) => {
      if (vars.requestId !== explainReqRef.current || vars.scopeKey !== scopeKeyRef.current) return;
      setExplainState({ scopeKey: vars.scopeKey, data: res });
    },
  });

  const triggerRead = (targetMonth: string, targetEntityId: string) => {
    if (!MONTH_RE.test(targetMonth)) return;
    const targetScope = `${orgSlug}:${targetMonth}:${targetEntityId}`;
    const requestId = ++readReqRef.current;
    explainReqRef.current += 1;
    setExplainState(null);
    explainMut.reset();
    readMut.mutate({
      month: targetMonth,
      legalEntityId: targetEntityId,
      scopeKey: targetScope,
      requestId,
    });
  };

  useEffect(() => {
    if (dataOverride !== undefined || errorOverride !== undefined) return;
    if (!MONTH_RE.test(month)) return;
    const requestId = ++readReqRef.current;
    const targetScope = `${orgSlug}:${month}:${legalEntityId}`;
    readMut.mutate({
      month,
      legalEntityId,
      scopeKey: targetScope,
      requestId,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orgSlug, month, legalEntityId, dataOverride, errorOverride]);

  const data =
    dataOverride ??
    (loadedState && loadedState.scopeKey === scopeKey ? loadedState.data : undefined);
  const queryError =
    errorOverride ??
    (readMut.error && readMut.variables?.scopeKey === scopeKey ? readMut.error : undefined);
  const explainError =
    explainMut.error && explainMut.variables?.scopeKey === scopeKey ? explainMut.error : undefined;
  const isPending = dataOverride === undefined && errorOverride === undefined && readMut.isPending;
  const explainResult =
    initialExplainOverride ??
    (explainState && explainState.scopeKey === scopeKey ? explainState.data : null);

  const entities = entitiesQ.data ?? [];

  return (
    <Card
      id="hr-gl-reconcile"
      ref={panelRef}
      tabIndex={-1}
      className="mt-6 block space-y-4 p-4 outline-none print:hidden"
      data-testid="hr-gl-reconcile-panel"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
          <p className="mt-1 text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>
        {orgSlug && (
          <a
            href={`/${encodeURIComponent(orgSlug)}/ledger?period=${encodeURIComponent(month)}`}
            className={buttonVariants({
              variant: 'outline',
              size: 'sm',
              className: `${PHONE_TARGET} max-w-full max-sm:h-auto max-sm:whitespace-normal`,
            })}
            data-testid="hr-gl-reconcile-open-ledger"
          >
            {t('openLedger')}
          </a>
        )}
      </div>

      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1">
          <Label htmlFor="hr-gl-reconcile-month">{t('monthLabel')}</Label>
          <Input
            id="hr-gl-reconcile-month"
            type="month"
            value={month}
            onChange={(e) => {
              const nextMonth = e.target.value;
              setMonth(nextMonth);
              setExplainState(null);
            }}
            className={PHONE_TARGET}
            data-testid="hr-gl-reconcile-month"
          />
        </div>

        <div className="min-w-0 max-w-full space-y-1">
          <Label htmlFor="hr-gl-reconcile-entity">{t('entityLabel')}</Label>
          <NativeSelect
            id="hr-gl-reconcile-entity"
            value={legalEntityId}
            onChange={(e) => {
              setLegalEntityId(e.target.value);
              setExplainState(null);
            }}
            className="max-w-full min-h-11 [&_select]:min-h-11"
            data-testid="hr-gl-reconcile-entity"
          >
            <NativeSelectOption value="">{t('defaultEntity')}</NativeSelectOption>
            {entities.map((ent) => (
              <NativeSelectOption key={ent.id} value={ent.id}>
                {ent.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>

        <Button
          type="button"
          variant="outline"
          className={`${PHONE_TARGET} max-w-full max-sm:h-auto max-sm:whitespace-normal`}
          loading={isPending}
          disabled={!validMonth}
          onClick={() => triggerRead(month, legalEntityId)}
          data-testid="hr-gl-reconcile-refresh-btn"
        >
          {t('refreshBtn')}
        </Button>

        <Button
          type="button"
          className={`${PHONE_TARGET} max-w-full max-sm:h-auto max-sm:whitespace-normal`}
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
          data-testid="hr-gl-reconcile-explain-btn"
        >
          {explainMut.isPending ? t('explainingBtn') : t('explainBtn')}
        </Button>
      </div>

      {entitiesQ.error && (
        <LoadError
          error={entitiesQ.error}
          refetch={() => entitiesQ.refetch()}
          isFetching={entitiesQ.isFetching}
        />
      )}
      {queryError && <ErrorText>{errorMessage(queryError)}</ErrorText>}
      {explainError && <ErrorText>{errorMessage(explainError)}</ErrorText>}

      {isPending && !data && (
        <HrHubSkeleton
          columns={7}
          rows={7}
          hasReadinessBanner
          hasStatStrip
          hasToolbar={false}
          testId="hr-gl-reconcile-skeleton"
        />
      )}

      {data && (
        <div className="space-y-4">
          <div
            className="space-y-2 rounded-lg bg-muted/30 p-3 text-xs"
            data-testid="hr-gl-reconcile-map-notice"
          >
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="outline">
                {data.regime === 'tt99' ? t('regimeTt99') : t('regimeTt133')} ({data.chartVersion})
              </Badge>
              <Badge variant={data.mapStatus === 'confirmed' ? 'success' : 'warning'}>
                {data.mapStatus === 'confirmed' ? t('mapConfirmed') : t('mapCommentary')}
              </Badge>
              <Badge variant="secondary">
                {t('frozenRunsCount', { count: String(data.frozenRunCount) })}
              </Badge>
              {data.proposals.pendingPostingCount > 0 && (
                <Badge variant="warning">
                  {t('pendingPostingBadge', { count: String(data.proposals.pendingPostingCount) })}
                </Badge>
              )}
              {data.proposals.pendingPaymentCount > 0 && (
                <Badge variant="warning">
                  {t('pendingPaymentBadge', { count: String(data.proposals.pendingPaymentCount) })}
                </Badge>
              )}
            </div>

            {data.mapStatus === 'commentary' && (
              <p className="text-muted-foreground">{t('commentaryHint')}</p>
            )}
            {!data.glAvailable && (
              <Alert variant="default" className="border-warning/30 bg-warning/10 text-foreground">
                {t('financeOffNotice')}
              </Alert>
            )}
            {data.incompleteBreakdownLines > 0 && (
              <p className="text-muted-foreground">
                {t('incompleteBreakdownNotice', { count: String(data.incompleteBreakdownLines) })}
              </p>
            )}
            {(data.proposals.latestPendingPostingProposalId ||
              data.proposals.latestPendingPaymentProposalId) &&
              orgSlug && (
                <div className="flex flex-wrap gap-3 pt-1">
                  {data.proposals.latestPendingPostingProposalId && (
                    <a
                      href={`/${encodeURIComponent(orgSlug)}/inbox/${encodeURIComponent(data.proposals.latestPendingPostingProposalId)}`}
                      className="inline-flex min-h-11 items-center font-medium text-link underline"
                    >
                      {t('openPendingPosting')}
                    </a>
                  )}
                  {data.proposals.latestPendingPaymentProposalId && (
                    <a
                      href={`/${encodeURIComponent(orgSlug)}/inbox/${encodeURIComponent(data.proposals.latestPendingPaymentProposalId)}`}
                      className="inline-flex min-h-11 items-center font-medium text-link underline"
                    >
                      {t('openPendingPayment')}
                    </a>
                  )}
                </div>
              )}
          </div>

          <StatStrip columns={4}>
            <StatCard
              density="compact"
              label={t('kpi.expectedAccrued')}
              value={<MoneyText>{f.money(data.totals.expectedAccrued, 'VND')}</MoneyText>}
              data-testid="hr-gl-reconcile-kpi-expected"
            />
            <StatCard
              density="compact"
              label={t('kpi.glCredit')}
              value={<MoneyText>{f.money(data.totals.glPeriodCredit, 'VND')}</MoneyText>}
              data-testid="hr-gl-reconcile-kpi-gl-credit"
            />
            <StatCard
              density="compact"
              label={t('kpi.accrualDelta')}
              value={<MoneyText>{formatSignedVnd(f.money, data.totals.accrualDelta)}</MoneyText>}
              data-testid="hr-gl-reconcile-kpi-delta"
            />
            <StatCard
              density="compact"
              label={t('kpi.unpaidRemaining')}
              value={<MoneyText>{f.money(data.totals.unpaidRemaining, 'VND')}</MoneyText>}
              data-testid="hr-gl-reconcile-kpi-unpaid"
            />
          </StatStrip>

          {data.frozenRunCount === 0 && money(data.totals.glPeriodCredit).isZero() ? (
            <Empty title={t('emptyTitle')} hint={t('emptyHint')} compact />
          ) : (
            <div data-testid="hr-gl-reconcile-table">
              <DataTable
                scrollFade
                stacked
                head={[
                  t('cols.account'),
                  t('cols.kind'),
                  t('cols.expectedAccrued'),
                  t('cols.glCredit'),
                  t('cols.glDebit'),
                  t('cols.accrualDelta'),
                  t('cols.unpaidRemaining'),
                  t('cols.status'),
                ]}
                numeric={[2, 3, 4, 5, 6]}
              >
                {data.accounts.map((row) => (
                  <TableRow key={row.accountCode} data-testid={`hr-gl-reconcile-row-${row.accountCode}`}>
                    <TableCell>
                      <CodeText>{row.accountCode}</CodeText>
                    </TableCell>
                    <TableCell data-label={t('cols.kind')}>{t(accountKindKey(row.kind))}</TableCell>
                    <TableCell data-label={t('cols.expectedAccrued')} className={NUM}>
                      <MoneyText>{f.money(row.expectedAccrued, 'VND')}</MoneyText>
                    </TableCell>
                    <TableCell data-label={t('cols.glCredit')} className={NUM}>
                      <MoneyText>{f.money(row.glPeriodCredit, 'VND')}</MoneyText>
                    </TableCell>
                    <TableCell data-label={t('cols.glDebit')} className={NUM}>
                      <MoneyText>{f.money(row.glPeriodDebit, 'VND')}</MoneyText>
                    </TableCell>
                    <TableCell data-label={t('cols.accrualDelta')} className={NUM}>
                      <MoneyText>{formatSignedVnd(f.money, row.accrualDelta)}</MoneyText>
                    </TableCell>
                    <TableCell data-label={t('cols.unpaidRemaining')} className={NUM}>
                      <MoneyText>{f.money(row.unpaidRemaining, 'VND')}</MoneyText>
                    </TableCell>
                    <TableCell data-label={t('cols.status')}>
                      <Badge variant={statusBadgeVariant(row.status)}>
                        {t(`statuses.${row.status}`)}
                      </Badge>
                    </TableCell>
                  </TableRow>
                ))}
              </DataTable>
            </div>
          )}

          <section
            className="space-y-3 rounded-lg bg-muted/30 p-4"
            aria-label={t('pitTieOut.title', { quarter: data.pitTieOut.quarter })}
            data-testid="hr-gl-reconcile-pit-tieout"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-foreground">
                  {t('pitTieOut.title', { quarter: data.pitTieOut.quarter })}
                </h3>
                <p className="mt-0.5 text-xs text-muted-foreground">{t('pitTieOut.subtitle')}</p>
              </div>
              <Badge variant={statusBadgeVariant(data.pitTieOut.status)}>
                {t(`statuses.${data.pitTieOut.status}`)}
              </Badge>
            </div>

            <dl className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2 lg:grid-cols-4">
              <div className="rounded-md bg-background/80 p-2.5">
                <dt className="text-xs text-muted-foreground">{t('pitTieOut.quarterExpected')}</dt>
                <dd className="mt-1 font-medium tabular-nums">
                  <MoneyText>{f.money(data.pitTieOut.quarterExpectedPit, 'VND')}</MoneyText>
                </dd>
              </div>
              <div className="rounded-md bg-background/80 p-2.5">
                <dt className="text-xs text-muted-foreground">{t('pitTieOut.quarterGlCredit')}</dt>
                <dd className="mt-1 font-medium tabular-nums">
                  <MoneyText>{f.money(data.pitTieOut.quarterGl3335Credit, 'VND')}</MoneyText>
                </dd>
              </div>
              <div className="rounded-md bg-background/80 p-2.5">
                <dt className="text-xs text-muted-foreground">{t('pitTieOut.quarterGlDebit')}</dt>
                <dd className="mt-1 font-medium tabular-nums">
                  <MoneyText>{f.money(data.pitTieOut.quarterGl3335Debit, 'VND')}</MoneyText>
                </dd>
              </div>
              <div className="rounded-md bg-background/80 p-2.5">
                <dt className="text-xs text-muted-foreground">{t('pitTieOut.quarterDelta')}</dt>
                <dd className="mt-1 font-medium tabular-nums">
                  <MoneyText>{formatSignedVnd(f.money, data.pitTieOut.quarterDelta)}</MoneyText>
                </dd>
              </div>
            </dl>

            <p className="text-xs text-muted-foreground">
              {t('pitTieOut.monthSummary', {
                month: data.month,
                expected: f.money(data.pitTieOut.monthExpectedPit, 'VND'),
                glCredit: f.money(data.pitTieOut.monthGl3335Credit, 'VND'),
                delta: formatSignedVnd(f.money, data.pitTieOut.monthDelta),
              })}
              {' | '}
              {data.pitTieOut.frozenMonthsInQuarter.length > 0
                ? t('pitTieOut.frozenMonths', {
                    months: data.pitTieOut.frozenMonthsInQuarter.join(', '),
                  })
                : t('pitTieOut.noFrozenMonths')}
            </p>
          </section>

          {explainResult && (
            <div
              className="space-y-3 rounded-lg bg-muted/30 p-4"
              data-testid="hr-gl-reconcile-explain-box"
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
              <p className="text-xs text-muted-foreground">{t('ai.advisoryNote')}</p>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
