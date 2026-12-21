// SPDX-License-Identifier: AGPL-3.0-only
// Stage 26 (S26-1, #8608): BHXH/BHYT/BHTN/KPCD fund-by-fund reconciliation (3383/3384/3385-3386/3382),
// C12 variance, D02-LT movement counts, TK1-TS readiness, and inline metered Ly variance explainer on /hr/declarations.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  vietnamToday,
  type HrBhxhFundCode,
  type HrBhxhFundStatus,
  type HrBhxhReconcileAiState,
  type HrPayrollBhxhReconcileExplainResult,
  type HrPayrollBhxhReconcileResult,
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
  status: HrBhxhFundStatus,
): 'success' | 'warning' | 'destructive' | 'secondary' | 'outline' {
  if (status === 'matched') return 'success';
  if (status === 'partial_payment') return 'warning';
  if (status === 'mismatch') return 'destructive';
  if (status === 'unposted') return 'secondary';
  return 'outline';
}

function aiBadgeVariant(state: HrBhxhReconcileAiState): 'brand' | 'warning' | 'secondary' {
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

type FundMessageKey = 'funds.social' | 'funds.health' | 'funds.unemployment' | 'funds.union';

function fundMessageKey(fund: HrBhxhFundCode): FundMessageKey {
  switch (fund) {
    case 'social':
      return 'funds.social';
    case 'health':
      return 'funds.health';
    case 'unemployment':
      return 'funds.unemployment';
    case 'union':
      return 'funds.union';
  }
}

export function HrBhxhFundReconcilePanel({
  orgSlug,
  initialMonth,
  dataOverride,
  errorOverride,
  initialExplainOverride,
}: {
  orgSlug: string;
  initialMonth?: string | undefined;
  dataOverride?: HrPayrollBhxhReconcileResult | undefined;
  errorOverride?: unknown;
  initialExplainOverride?: HrPayrollBhxhReconcileExplainResult | null | undefined;
}) {
  const t = useTranslations('hrDeclarations.bhxhFundReconcile');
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

  const [loadedState, setLoadedState] = useState<{
    scopeKey: string;
    data: HrPayrollBhxhReconcileResult;
  } | null>(dataOverride ? { scopeKey, data: dataOverride } : null);
  const [explainState, setExplainState] = useState<{
    scopeKey: string;
    data: HrPayrollBhxhReconcileExplainResult;
  } | null>(initialExplainOverride ? { scopeKey, data: initialExplainOverride } : null);

  useEffect(() => {
    scopeKeyRef.current = scopeKey;
  }, [scopeKey]);

  useEffect(() => {
    if (initialMonth && MONTH_RE.test(initialMonth)) {
      setMonth(initialMonth);
    }
  }, [initialMonth]);

  const entitiesQ = useQuery({
    queryKey: ['legalEntities', 'list', orgSlug],
    queryFn: () => api.legalEntities.list(),
    enabled: dataOverride === undefined && errorOverride === undefined,
    staleTime: 30_000,
    retry: false,
  });

  const readMut = useMutation({
    mutationFn: async (vars: {
      month: string;
      legalEntityId: string;
      scopeKey: string;
      requestId: number;
    }) =>
      api.hr.payroll.bhxhReconcile.read({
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
      api.hr.payroll.bhxhReconcile.explain({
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
    explainState && explainState.scopeKey === scopeKey ? explainState.data : null;

  const entities = entitiesQ.data ?? [];

  return (
    <Card
      id="hr-bhxh-fund-reconcile"
      className="mt-6 block space-y-4 p-4 print:hidden"
      data-testid="hr-bhxh-fund-reconcile-panel"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
          <p className="mt-1 text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>
        {orgSlug && (
          <a
            href={`/${encodeURIComponent(orgSlug)}/ledger?period=${encodeURIComponent(validMonth ? month : defaultMonth)}`}
            className={buttonVariants({
              variant: 'outline',
              size: 'sm',
              className: `${PHONE_TARGET} max-w-full max-sm:h-auto max-sm:whitespace-normal`,
            })}
            data-testid="hr-bhxh-fund-reconcile-open-ledger"
          >
            {t('openLedger')}
          </a>
        )}
      </div>

      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1">
          <Label htmlFor="hr-bhxh-fund-reconcile-month">{t('monthLabel')}</Label>
          <Input
            id="hr-bhxh-fund-reconcile-month"
            type="month"
            value={month}
            onChange={(e) => {
              setMonth(e.target.value);
              setExplainState(null);
            }}
            className={`${PHONE_TARGET} tabular-nums`}
            data-testid="hr-bhxh-fund-reconcile-month"
          />
        </div>

        <div className="min-w-0 max-w-full space-y-1">
          <Label htmlFor="hr-bhxh-fund-reconcile-entity">{t('entityLabel')}</Label>
          <NativeSelect
            id="hr-bhxh-fund-reconcile-entity"
            value={legalEntityId}
            onChange={(e) => {
              setLegalEntityId(e.target.value);
              setExplainState(null);
            }}
            className="max-w-full min-h-11 [&_select]:min-h-11"
            data-testid="hr-bhxh-fund-reconcile-entity"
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
          data-testid="hr-bhxh-fund-reconcile-refresh-btn"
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
          data-testid="hr-bhxh-fund-reconcile-explain-btn"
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
          rows={4}
          hasReadinessBanner
          hasStatStrip
          hasToolbar={false}
          testId="hr-bhxh-fund-reconcile-skeleton"
        />
      )}

      {data && (
        <div className="space-y-4">
          <div
            className="space-y-2 rounded-lg bg-muted/30 p-3 text-xs"
            data-testid="hr-bhxh-fund-reconcile-summary-banner"
          >
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="outline" data-testid="hr-bhxh-fund-reconcile-regime-badge">
                {data.regime === 'tt99' ? t('regimeTt99') : t('regimeTt133')}
              </Badge>
              <Badge variant="secondary">
                {t('runsBadge', { count: String(data.approvedRunCount) })}
              </Badge>
              <Badge
                variant={
                  data.c12.imported
                    ? data.c12.missingCount === 0 &&
                      data.c12.extraCount === 0 &&
                      data.c12.diffCount === 0 &&
                      money(data.c12.diffTotal).isZero()
                      ? 'success'
                      : 'warning'
                    : 'outline'
                }
                data-testid="hr-bhxh-fund-reconcile-c12-badge"
              >
                {data.c12.imported ? t('c12ImportedBadge') : t('c12MissingBadge')}
              </Badge>
              <Badge variant="secondary" data-testid="hr-bhxh-fund-reconcile-d02-badge">
                {t('d02Badge', {
                  increase: String(data.movements.d02Increase),
                  adjust: String(data.movements.d02Adjust),
                  decrease: String(data.movements.d02Decrease),
                })}
              </Badge>
              <Badge
                variant={data.tk1ts.missingInsuranceCount > 0 ? 'warning' : 'success'}
                data-testid="hr-bhxh-fund-reconcile-tk1ts-badge"
              >
                {data.tk1ts.missingInsuranceCount > 0
                  ? t('tk1tsMissingBadge', { count: String(data.tk1ts.missingInsuranceCount) })
                  : t('tk1tsCompleteBadge', {
                      withIns: String(data.tk1ts.withInsuranceCount),
                      active: String(data.tk1ts.activeEmployeeCount),
                    })}
              </Badge>
              {data.tk1ts.erasedCount > 0 && (
                <Badge variant="outline">
                  {t('erasedBadge', { count: String(data.tk1ts.erasedCount) })}
                </Badge>
              )}
            </div>

            <p className="text-muted-foreground">
              {t('sourceBreakdown', {
                employeeTotal: f.money(data.payrollEmployeeTotal, 'VND'),
                employerTotal: f.money(data.payrollEmployerTotal, 'VND'),
                unionTotal: f.money(data.payrollUnionFeeTotal, 'VND'),
              })}
            </p>

            {!data.glAvailable && (
              <Alert variant="default" className="border-warning/30 bg-warning/10 text-foreground">
                {data.glWarning || t('financeOffNotice')}
              </Alert>
            )}
          </div>

          <StatStrip columns={4}>
            <StatCard
              density="compact"
              label={t('kpi.totalInsurance')}
              value={<MoneyText>{f.money(data.payrollTotalInsurance, 'VND')}</MoneyText>}
              data-testid="hr-bhxh-fund-reconcile-kpi-total"
            />
            <StatCard
              density="compact"
              label={t('kpi.c12Total')}
              value={
                data.c12.imported ? (
                  <MoneyText>{f.money(data.c12.c12Total, 'VND')}</MoneyText>
                ) : (
                  <span>{t('c12NotImportedValue')}</span>
                )
              }
              data-testid="hr-bhxh-fund-reconcile-kpi-c12"
            />
            <StatCard
              density="compact"
              label={t('kpi.c12Diff')}
              value={<MoneyText>{formatSignedVnd(f.money, data.c12.diffTotal)}</MoneyText>}
              data-testid="hr-bhxh-fund-reconcile-kpi-c12-diff"
            />
            <StatCard
              density="compact"
              label={t('kpi.d02Total')}
              value={<span className="tabular-nums">{data.movements.d02Total}</span>}
              data-testid="hr-bhxh-fund-reconcile-kpi-d02"
            />
          </StatStrip>

          <div
            className="grid gap-3 md:grid-cols-2"
            data-testid="hr-bhxh-fund-reconcile-readiness-grid"
          >
            <div className="rounded-lg bg-muted/30 p-3 text-xs">
              <p className="font-medium text-foreground">{t('c12BoxTitle')}</p>
              <p className="mt-1 text-muted-foreground tabular-nums">
                {t('c12BoxDetail', {
                  payrollBhxh: f.money(data.c12.payrollBhxhTotal, 'VND'),
                  c12Total: f.money(data.c12.c12Total, 'VND'),
                  missing: String(data.c12.missingCount),
                  extra: String(data.c12.extraCount),
                  diff: String(data.c12.diffCount),
                })}
              </p>
            </div>
            <div className="rounded-lg bg-muted/30 p-3 text-xs">
              <p className="font-medium text-foreground">{t('tk1tsBoxTitle')}</p>
              <p className="mt-1 text-muted-foreground tabular-nums">
                {t('tk1tsBoxDetail', {
                  active: String(data.tk1ts.activeEmployeeCount),
                  withIns: String(data.tk1ts.withInsuranceCount),
                  missingIns: String(data.tk1ts.missingInsuranceCount),
                  erased: String(data.tk1ts.erasedCount),
                })}
              </p>
            </div>
          </div>

          {data.approvedRunCount === 0 &&
          data.funds.every(
            (row) =>
              money(row.payrollTotal).isZero() &&
              money(row.glCredit).isZero() &&
              money(row.glDebit).isZero(),
          ) ? (
            <Empty title={t('emptyTitle')} hint={t('emptyHint')} compact />
          ) : (
            <div data-testid="hr-bhxh-fund-reconcile-table">
              <DataTable
                scrollFade
                stacked
                head={[
                  t('cols.fund'),
                  t('cols.accountCode'),
                  t('cols.payrollEmployee'),
                  t('cols.payrollEmployer'),
                  t('cols.payrollTotal'),
                  t('cols.glCredit'),
                  t('cols.glDebit'),
                  t('cols.glClosingCredit'),
                  t('cols.delta'),
                  t('cols.unpaidRemaining'),
                  t('cols.status'),
                ]}
                numeric={[2, 3, 4, 5, 6, 7, 8, 9]}
              >
                {data.funds.map((row) => (
                  <TableRow
                    key={row.fund}
                    data-testid={`hr-bhxh-fund-reconcile-row-${row.accountCode}`}
                  >
                    <TableCell className="font-medium">{t(fundMessageKey(row.fund))}</TableCell>
                    <TableCell data-label={t('cols.accountCode')}>
                      <CodeText>{row.accountCode}</CodeText>
                    </TableCell>
                    <TableCell data-label={t('cols.payrollEmployee')} className={NUM}>
                      <MoneyText>{f.money(row.payrollEmployee, 'VND')}</MoneyText>
                    </TableCell>
                    <TableCell data-label={t('cols.payrollEmployer')} className={NUM}>
                      <MoneyText>{f.money(row.payrollEmployer, 'VND')}</MoneyText>
                    </TableCell>
                    <TableCell data-label={t('cols.payrollTotal')} className={NUM}>
                      <MoneyText>{f.money(row.payrollTotal, 'VND')}</MoneyText>
                    </TableCell>
                    <TableCell data-label={t('cols.glCredit')} className={NUM}>
                      <MoneyText>{f.money(row.glCredit, 'VND')}</MoneyText>
                    </TableCell>
                    <TableCell data-label={t('cols.glDebit')} className={NUM}>
                      <MoneyText>{f.money(row.glDebit, 'VND')}</MoneyText>
                    </TableCell>
                    <TableCell data-label={t('cols.glClosingCredit')} className={NUM}>
                      <MoneyText>{f.money(row.glClosingCredit, 'VND')}</MoneyText>
                    </TableCell>
                    <TableCell data-label={t('cols.delta')} className={NUM}>
                      <MoneyText>{formatSignedVnd(f.money, row.delta)}</MoneyText>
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

          {explainResult && (
            <div
              className="space-y-3 rounded-lg bg-muted/30 p-4"
              data-testid="hr-bhxh-fund-reconcile-explain-box"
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
