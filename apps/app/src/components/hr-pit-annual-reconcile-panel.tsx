// SPDX-License-Identifier: AGPL-3.0-only
// Stage 25 (S25-1, #8575): Annual PIT-to-GL 3335 reconciliation (05-1 + 05-2),
// 08/UQ & 03/TNCN readiness checklist, and inline metered Ly annual settlement audit on /hr/declarations.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  vietnamToday,
  type HrPayrollPitAnnualExplainResult,
  type HrPayrollPitAnnualReconcileResult,
  type HrPitAnnualAiState,
  type HrPitAnnualStatus,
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
import { DataTable, Empty, ErrorText, LoadError, MoneyText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, clientForOrg, errorMessage } from '../lib/api.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const NUM = 'text-right font-sans tabular-nums whitespace-nowrap';

function statusBadgeVariant(
  status: HrPitAnnualStatus,
): 'success' | 'warning' | 'destructive' | 'secondary' | 'outline' {
  if (status === 'matched') return 'success';
  if (status === 'partial_payment') return 'warning';
  if (status === 'mismatch') return 'destructive';
  if (status === 'unposted') return 'secondary';
  return 'outline';
}

function aiBadgeVariant(state: HrPitAnnualAiState): 'brand' | 'warning' | 'secondary' {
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

function isValidTaxYear(year: number): boolean {
  return Number.isInteger(year) && year >= 2020 && year <= 2099;
}

export function HrPitAnnualReconcilePanel({
  orgSlug,
  initialYear,
  dataOverride,
  errorOverride,
  initialExplainOverride,
}: {
  orgSlug: string;
  initialYear?: number | undefined;
  dataOverride?: HrPayrollPitAnnualReconcileResult | undefined;
  errorOverride?: unknown;
  initialExplainOverride?: HrPayrollPitAnnualExplainResult | null | undefined;
}) {
  const t = useTranslations('hrDeclarations.pitAnnual');
  const lang = useLocale() === 'en' ? 'en' : 'vi';
  const f = useFormat();
  const api = orgSlug ? clientForOrg(orgSlug) : client;

  const fallbackYear = Number(vietnamToday().slice(0, 4)) || 2026;
  const defaultYear =
    initialYear !== undefined && isValidTaxYear(initialYear)
      ? initialYear
      : (dataOverride?.taxYear ?? fallbackYear);

  const [taxYearInput, setTaxYearInput] = useState(String(defaultYear));
  const [legalEntityId, setLegalEntityId] = useState(dataOverride?.legalEntityId ?? '');

  const parsedYear = Number(taxYearInput);
  const validYear = isValidTaxYear(parsedYear);
  const normalizedYear = validYear ? String(parsedYear) : taxYearInput.trim();
  const scopeKey = `${orgSlug}:${normalizedYear}:${legalEntityId}`;
  const scopeKeyRef = useRef(scopeKey);
  const readReqRef = useRef(0);
  const explainReqRef = useRef(0);

  const [loadedState, setLoadedState] = useState<{
    scopeKey: string;
    data: HrPayrollPitAnnualReconcileResult;
  } | null>(dataOverride ? { scopeKey, data: dataOverride } : null);
  const [explainState, setExplainState] = useState<{
    scopeKey: string;
    data: HrPayrollPitAnnualExplainResult;
  } | null>(initialExplainOverride ? { scopeKey, data: initialExplainOverride } : null);

  useEffect(() => {
    scopeKeyRef.current = scopeKey;
  }, [scopeKey]);

  useEffect(() => {
    if (initialYear !== undefined && isValidTaxYear(initialYear)) {
      setTaxYearInput(String(initialYear));
    }
  }, [initialYear]);

  const entitiesQ = useQuery({
    queryKey: ['legalEntities', 'list', orgSlug],
    queryFn: () => api.legalEntities.list(),
    enabled: dataOverride === undefined && errorOverride === undefined,
    staleTime: 30_000,
    retry: false,
  });

  const readMut = useMutation({
    mutationFn: async (vars: {
      taxYear: number;
      legalEntityId: string;
      scopeKey: string;
      requestId: number;
    }) =>
      api.hr.payroll.pitAnnual.reconcile({
        taxYear: vars.taxYear,
        ...(vars.legalEntityId ? { legalEntityId: vars.legalEntityId } : {}),
      }),
    onSuccess: (res, vars) => {
      if (vars.requestId !== readReqRef.current || vars.scopeKey !== scopeKeyRef.current) return;
      setLoadedState({ scopeKey: vars.scopeKey, data: res });
    },
  });

  const explainMut = useMutation({
    mutationFn: async (vars: {
      taxYear: number;
      legalEntityId: string;
      lang: 'vi' | 'en';
      scopeKey: string;
      requestId: number;
    }) =>
      api.hr.payroll.pitAnnual.explain({
        taxYear: vars.taxYear,
        ...(vars.legalEntityId ? { legalEntityId: vars.legalEntityId } : {}),
        lang: vars.lang,
        withAi: true,
      }),
    onSuccess: (res, vars) => {
      if (vars.requestId !== explainReqRef.current || vars.scopeKey !== scopeKeyRef.current) return;
      setExplainState({ scopeKey: vars.scopeKey, data: res });
    },
  });

  const triggerRead = (targetYear: number, targetEntityId: string) => {
    if (!isValidTaxYear(targetYear)) return;
    const targetScope = `${orgSlug}:${targetYear}:${targetEntityId}`;
    const requestId = ++readReqRef.current;
    explainReqRef.current += 1;
    setExplainState(null);
    explainMut.reset();
    readMut.mutate({
      taxYear: targetYear,
      legalEntityId: targetEntityId,
      scopeKey: targetScope,
      requestId,
    });
  };

  useEffect(() => {
    if (dataOverride !== undefined || errorOverride !== undefined) return;
    if (!isValidTaxYear(parsedYear)) return;
    const requestId = ++readReqRef.current;
    const targetScope = `${orgSlug}:${parsedYear}:${legalEntityId}`;
    readMut.mutate({
      taxYear: parsedYear,
      legalEntityId,
      scopeKey: targetScope,
      requestId,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orgSlug, parsedYear, legalEntityId, dataOverride, errorOverride]);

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

  const fetchedEntities = entitiesQ.data ?? [];
  const entities =
    dataOverride?.legalEntityId &&
    !fetchedEntities.some((ent) => ent.id === dataOverride.legalEntityId)
      ? [
          {
            id: dataOverride.legalEntityId,
            name: dataOverride.legalEntityName || dataOverride.legalEntityId,
          },
          ...fetchedEntities,
        ]
      : fetchedEntities;

  return (
    <Card
      id="hr-pit-annual-reconcile"
      className="mt-6 block space-y-4 p-4 print:hidden"
      data-testid="hr-pit-annual-reconcile-panel"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
          <p className="mt-1 text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>
        {orgSlug && (
          <a
            href={`/${encodeURIComponent(orgSlug)}/ledger?period=${encodeURIComponent(String(validYear ? parsedYear : defaultYear))}`}
            className={buttonVariants({
              variant: 'outline',
              size: 'sm',
              className: `${PHONE_TARGET} min-h-11 max-w-full max-sm:h-auto max-sm:whitespace-normal`,
            })}
            data-testid="hr-pit-annual-open-ledger"
          >
            {t('openLedger')}
          </a>
        )}
      </div>

      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1">
          <Label htmlFor="hr-pit-annual-year">{t('yearLabel')}</Label>
          <Input
            id="hr-pit-annual-year"
            type="number"
            min={2020}
            max={2099}
            value={taxYearInput}
            onChange={(e) => {
              setTaxYearInput(e.target.value);
              setExplainState(null);
            }}
            className={`${PHONE_TARGET} w-28 tabular-nums`}
            data-testid="hr-pit-annual-year"
          />
        </div>

        <div className="min-w-0 max-w-full space-y-1">
          <Label htmlFor="hr-pit-annual-entity">{t('entityLabel')}</Label>
          <NativeSelect
            id="hr-pit-annual-entity"
            value={legalEntityId}
            onChange={(e) => {
              setLegalEntityId(e.target.value);
              setExplainState(null);
            }}
            className="max-w-full min-h-11 [&_select]:min-h-11"
            data-testid="hr-pit-annual-entity"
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
          disabled={!validYear}
          onClick={() => triggerRead(parsedYear, legalEntityId)}
          data-testid="hr-pit-annual-refresh-btn"
        >
          {t('refreshBtn')}
        </Button>

        <Button
          type="button"
          className={`${PHONE_TARGET} max-w-full max-sm:h-auto max-sm:whitespace-normal`}
          loading={explainMut.isPending}
          disabled={!validYear || isPending || !data}
          onClick={() => {
            const requestId = ++explainReqRef.current;
            explainMut.mutate({
              taxYear: parsedYear,
              legalEntityId,
              lang,
              scopeKey,
              requestId,
            });
          }}
          data-testid="hr-pit-annual-explain-btn"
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
          rows={6}
          hasReadinessBanner
          hasStatStrip
          hasToolbar={false}
          testId="hr-pit-annual-reconcile-skeleton"
        />
      )}

      {data && (
        <div className="space-y-4">
          <div
            className="space-y-2 rounded-lg bg-muted/30 p-3 text-xs"
            data-testid="hr-pit-annual-summary-banner"
          >
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={statusBadgeVariant(data.status)} data-testid="hr-pit-annual-status-badge">
                {t(`statuses.${data.status}`)}
              </Badge>
              <Badge variant="outline">
                {t('yearBadge', { year: String(data.taxYear) })}
              </Badge>
              <Badge variant="secondary">
                {t('checklistBadges.total', { count: String(data.checklist.total) })}
              </Badge>
              <Badge variant="success">
                {t('checklistBadges.authorized', { count: String(data.checklist.authorized) })}
              </Badge>
              {data.checklist.pendingAuth > 0 && (
                <Badge variant="warning">
                  {t('checklistBadges.pendingAuth', { count: String(data.checklist.pendingAuth) })}
                </Badge>
              )}
              {data.checklist.declined > 0 && (
                <Badge variant="outline">
                  {t('checklistBadges.declined', { count: String(data.checklist.declined) })}
                </Badge>
              )}
              {data.checklist.missing03Tncn > 0 && (
                <Badge variant="destructive" data-testid="hr-pit-annual-missing-03-badge">
                  {t('checklistBadges.missing03Tncn', { count: String(data.checklist.missing03Tncn) })}
                </Badge>
              )}
              {data.checklist.erasedCount > 0 && (
                <Badge variant="outline">
                  {t('checklistBadges.erasedCount', { count: String(data.checklist.erasedCount) })}
                </Badge>
              )}
            </div>

            <p className="text-muted-foreground">
              {t('sourceBreakdown', {
                employeePit: f.money(data.employeePitTotal, 'VND'),
                contractorPit: f.money(data.contractorPitTotal, 'VND'),
                openingCredit: f.money(data.gl3335OpeningCredit, 'VND'),
                closingCredit: f.money(data.gl3335ClosingCredit, 'VND'),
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
              label={t('kpi.expectedTotalPit')}
              value={<MoneyText>{f.money(data.expectedTotalPit, 'VND')}</MoneyText>}
              data-testid="hr-pit-annual-kpi-expected"
            />
            <StatCard
              density="compact"
              label={t('kpi.glCredit')}
              value={<MoneyText>{f.money(data.gl3335AnnualCredit, 'VND')}</MoneyText>}
              data-testid="hr-pit-annual-kpi-gl-credit"
            />
            <StatCard
              density="compact"
              label={t('kpi.annualDelta')}
              value={<MoneyText>{formatSignedVnd(f.money, data.annualDelta)}</MoneyText>}
              data-testid="hr-pit-annual-kpi-delta"
            />
            <StatCard
              density="compact"
              label={t('kpi.unpaidRemaining')}
              value={<MoneyText>{f.money(data.unpaidRemaining, 'VND')}</MoneyText>}
              data-testid="hr-pit-annual-kpi-unpaid"
            />
          </StatStrip>

          {money(data.expectedTotalPit).isZero() &&
          money(data.gl3335AnnualCredit).isZero() &&
          money(data.gl3335AnnualDebit).isZero() &&
          data.months.every(
            (m) =>
              m.frozenRunCount === 0 &&
              money(m.expectedPit).isZero() &&
              money(m.gl3335Credit).isZero() &&
              money(m.gl3335Debit).isZero(),
          ) ? (
            <Empty title={t('emptyTitle')} hint={t('emptyHint')} compact />
          ) : (
            <div data-testid="hr-pit-annual-table">
              <DataTable
                scrollFade
                stacked
                head={[
                  t('cols.month'),
                  t('cols.frozenRuns'),
                  t('cols.employeePit'),
                  t('cols.contractorPit'),
                  t('cols.expectedPit'),
                  t('cols.glCredit'),
                  t('cols.glDebit'),
                  t('cols.delta'),
                  t('cols.status'),
                ]}
                numeric={[1, 2, 3, 4, 5, 6, 7]}
              >
                {data.months.map((row) => (
                  <TableRow key={row.month} data-testid={`hr-pit-annual-row-${row.month}`}>
                    <TableCell className="font-sans tabular-nums whitespace-nowrap">
                      {row.month}
                    </TableCell>
                    <TableCell data-label={t('cols.frozenRuns')} className={NUM}>
                      {row.frozenRunCount}
                    </TableCell>
                    <TableCell data-label={t('cols.employeePit')} className={NUM}>
                      <MoneyText>{f.money(row.employeePit, 'VND')}</MoneyText>
                    </TableCell>
                    <TableCell data-label={t('cols.contractorPit')} className={NUM}>
                      <MoneyText>{f.money(row.contractorPit, 'VND')}</MoneyText>
                    </TableCell>
                    <TableCell data-label={t('cols.expectedPit')} className={NUM}>
                      <MoneyText>{f.money(row.expectedPit, 'VND')}</MoneyText>
                    </TableCell>
                    <TableCell data-label={t('cols.glCredit')} className={NUM}>
                      <MoneyText>{f.money(row.gl3335Credit, 'VND')}</MoneyText>
                    </TableCell>
                    <TableCell data-label={t('cols.glDebit')} className={NUM}>
                      <MoneyText>{f.money(row.gl3335Debit, 'VND')}</MoneyText>
                    </TableCell>
                    <TableCell data-label={t('cols.delta')} className={NUM}>
                      <MoneyText>{formatSignedVnd(f.money, row.delta)}</MoneyText>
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
              data-testid="hr-pit-annual-explain-box"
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
