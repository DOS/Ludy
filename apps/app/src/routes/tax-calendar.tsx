// SPDX-License-Identifier: AGPL-3.0-only
// Unified Tax Compliance Calendar & Filing Readiness Hub (/$slug/accounting/tax-calendar; Wave 5A-2, #9887; Refs #9885).
// Works 100% with AI off; with AI on, Ly surfaces an inline domain priority & missing-evidence brief via CoworkerAttribution
// (zero conversational chat drawer or "Ask Ly" buttons per #1210 / DESIGN.md 1.1). Humans confirm mark-done actions.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  vietnamToday,
  type FctCadence,
  type TaxCalendarBriefAction,
  type TaxCalendarHorizon,
  type TaxCalendarHubItem,
  type TaxObligation,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { CoworkerAttribution, ProposalSurface } from '../components/proposal-surface.tsx';
import {
  DataTable,
  Empty,
  ErrorText,
  LoadError,
  MoneyText,
  Notice,
  PageCanvas,
  PageHeader,
  TableSkeleton,
} from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { decodeBase64ToBlob } from '../lib/month-end-hub.ts';
import {
  TAX_CALENDAR_FILTERS,
  buildTaxCalendarYearOptions,
  computeTaxCalendarKpis,
  filterTaxCalendarItems,
  formatTaxCalendarPeriod,
  isMarkableTaxObligation,
  readinessBadgeVariant,
  resolveObligationDeepLink,
  sortTaxCalendarItems,
  type TaxCalendarDeepLink,
  type TaxCalendarFilter,
} from '../lib/tax-calendar-hub.ts';

function DomainDeepLink({
  target,
  slug,
  className,
  testId,
  ariaLabel,
  children,
}: {
  target: TaxCalendarDeepLink;
  slug: string;
  className?: string | undefined;
  testId?: string | undefined;
  ariaLabel?: string | undefined;
  children: ReactNode;
}) {
  const params = { slug };
  switch (target.kind) {
    case 'vat':
      return (
        <Link to="/$slug/vat" params={params} className={className} data-testid={testId} aria-label={ariaLabel}>
          {children}
        </Link>
      );
    case 'fct':
      return (
        <Link to="/$slug/accounting/fct" params={params} className={className} data-testid={testId} aria-label={ariaLabel}>
          {children}
        </Link>
      );
    case 'risk_control':
      return (
        <Link
          to="/$slug/accounting/risk-control"
          params={params}
          className={className}
          data-testid={testId}
          aria-label={ariaLabel}
        >
          {children}
        </Link>
      );
    case 'month_end_receipts':
      return (
        <Link
          to="/$slug/accounting/month-end"
          params={params}
          hash={target.hash}
          className={className}
          data-testid={testId}
          aria-label={ariaLabel}
        >
          {children}
        </Link>
      );
  }
}

export function TaxCalendarPage() {
  const t = useTranslations('financeTaxCalendar');
  const tt = useTranslations('taxCalendar');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const f = useFormat();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const entity = useChosenEntity();

  const today = useMemo(() => vietnamToday(), []);
  const yearOptions = useMemo(() => buildTaxCalendarYearOptions(today), [today]);
  const [horizon, setHorizon] = useState<TaxCalendarHorizon>('90d');
  const [year, setYear] = useState<number>(() => yearOptions[1] ?? 2026);
  const [fctCadence, setFctCadence] = useState<FctCadence>('per_occurrence');
  const [filter, setFilter] = useState<TaxCalendarFilter>('all');

  const [downloadingReceiptId, setDownloadingReceiptId] = useState<string | null>(null);
  const [receiptDownloadErr, setReceiptDownloadErr] = useState<string | null>(null);
  const [markNotice, setMarkNotice] = useState<string | null>(null);
  const [markingItemId, setMarkingItemId] = useState<string | null>(null);

  const markNoticeRef = useRef<HTMLDivElement | null>(null);
  const markErrorRef = useRef<HTMLDivElement | null>(null);
  const receiptErrRef = useRef<HTMLDivElement | null>(null);

  const yearSelectId = useId();
  const horizonGroupId = useId();
  const cadenceGroupId = useId();
  const filterGroupId = useId();

  const hubInput = useMemo(
    () => ({
      horizon,
      ...(horizon === 'year' ? { year } : {}),
      fctCadence,
      ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
    }),
    [horizon, year, fctCadence, entity.legalEntityId],
  );

  const hubQuery = useQuery({
    ...orpc.financeTax.taxCalendarHub.queryOptions({ input: hubInput }),
    enabled: entity.ready,
    staleTime: 60_000,
  });

  const briefInput = useMemo(
    () => ({
      ...hubInput,
      lang: locale as 'vi' | 'en',
    }),
    [hubInput, locale],
  );

  const briefQuery = useQuery({
    ...orpc.financeTax.taxCalendarBrief.queryOptions({ input: briefInput }),
    enabled: entity.ready && hubQuery.isSuccess,
    staleTime: 60_000,
    retry: false,
  });

  const markDoneMutation = useMutation({
    mutationFn: async (vars: { itemId: string; obligation: TaxObligation; period: string; legalEntityId: string }) => {
      setMarkingItemId(vars.itemId);
      setMarkNotice(null);
      return client.org.markTaxObligation({
        obligation: vars.obligation,
        period: vars.period,
        done: true,
        legalEntityId: vars.legalEntityId,
      });
    },
    onSuccess: async () => {
      setMarkNotice(t('actions.markedDone'));
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: orpc.financeTax.taxCalendarHub.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.financeTax.taxCalendarBrief.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.org.overview.key() }),
      ]);
    },
    onSettled: () => {
      setMarkingItemId(null);
    },
  });

  const resetMarkDoneRef = useRef(markDoneMutation.reset);
  resetMarkDoneRef.current = markDoneMutation.reset;

  useEffect(() => {
    setMarkNotice(null);
    setReceiptDownloadErr(null);
    resetMarkDoneRef.current();
  }, [entity.legalEntityId, horizon, year, fctCadence]);

  useEffect(() => {
    if (markNotice && markNoticeRef.current) {
      markNoticeRef.current.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      markNoticeRef.current.focus?.({ preventScroll: true });
    }
  }, [markNotice]);

  useEffect(() => {
    if (markDoneMutation.isError && markErrorRef.current) {
      markErrorRef.current.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      markErrorRef.current.focus?.({ preventScroll: true });
    }
  }, [markDoneMutation.isError]);

  useEffect(() => {
    if (receiptDownloadErr && receiptErrRef.current) {
      receiptErrRef.current.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      receiptErrRef.current.focus?.({ preventScroll: true });
    }
  }, [receiptDownloadErr]);

  const handleDownloadReceipt = async (receiptId: string) => {
    setReceiptDownloadErr(null);
    setDownloadingReceiptId(receiptId);
    try {
      const res = await client.financeMonthEnd.taxFilingReceipts.download({ receiptId });
      const blob = decodeBase64ToBlob(res.contentBase64, res.contentType);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = res.fileName;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
    } catch {
      setReceiptDownloadErr(t('actions.downloadReceiptError'));
    } finally {
      setDownloadingReceiptId(null);
    }
  };

  const hub = hubQuery.data;
  const kpis = useMemo(
    () => (hub ? computeTaxCalendarKpis(hub.items, hub.summary) : null),
    [hub],
  );
  const visibleItems = useMemo(
    () => (hub ? sortTaxCalendarItems(filterTaxCalendarItems(hub.items, filter)) : []),
    [hub, filter],
  );

  const brief = briefQuery.data;
  const briefAiUsed = brief?.ai === 'used' && !brief.fallback;

  return (
    <PageCanvas>
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Link
              to="/$slug/vat"
              params={{ slug }}
              className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11')}
              data-testid="tax-calendar-quick-vat"
            >
              {t('quickLinks.vat')}
            </Link>
            <Link
              to="/$slug/accounting/fct"
              params={{ slug }}
              className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11')}
              data-testid="tax-calendar-quick-fct"
            >
              {t('quickLinks.fct')}
            </Link>
            <Link
              to="/$slug/accounting/month-end"
              params={{ slug }}
              hash="receipts"
              className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11')}
              data-testid="tax-calendar-quick-receipts"
            >
              {t('quickLinks.receipts')}
            </Link>
            <Link
              to="/$slug/accounting/risk-control"
              params={{ slug }}
              className={cn(buttonVariants({ variant: 'ghost', size: 'sm' }), 'min-h-11')}
              data-testid="tax-calendar-quick-risk"
            >
              {t('quickLinks.riskControl')}
            </Link>
          </div>
        }
      />

      {/* Horizon & FCT Cadence Controls */}
      <Card className="mb-6 p-4" data-testid="tax-calendar-controls">
        <div className="flex flex-wrap items-end gap-4">
          <div className="flex flex-col gap-1.5">
            <span id={horizonGroupId} className="text-xs font-medium text-muted-foreground">
              {t('controls.horizonLabel')}
            </span>
            <div role="group" aria-labelledby={horizonGroupId} className="inline-flex flex-wrap gap-1.5">
              <Button
                type="button"
                size="sm"
                variant={horizon === '90d' ? 'default' : 'outline'}
                aria-pressed={horizon === '90d'}
                className="min-h-11"
                onClick={() => setHorizon('90d')}
                data-testid="tax-calendar-horizon-90d"
              >
                {t('controls.horizon90d')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={horizon === 'year' ? 'default' : 'outline'}
                aria-pressed={horizon === 'year'}
                className="min-h-11"
                onClick={() => setHorizon('year')}
                data-testid="tax-calendar-horizon-year"
              >
                {t('controls.horizonYear')}
              </Button>
            </div>
          </div>

          {horizon === 'year' && (
            <div className="flex flex-col gap-1.5">
              <label htmlFor={yearSelectId} className="text-xs font-medium text-muted-foreground">
                {t('controls.yearLabel')}
              </label>
              <NativeSelect
                id={yearSelectId}
                value={String(year)}
                onChange={(e) => setYear(Number(e.target.value))}
                className="min-h-11"
                data-testid="tax-calendar-year-select"
              >
                {yearOptions.map((y) => (
                  <NativeSelectOption key={y} value={String(y)}>
                    {String(y)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}

          <div className="flex flex-col gap-1.5">
            <span id={cadenceGroupId} className="text-xs font-medium text-muted-foreground">
              {t('controls.fctCadenceLabel')}
            </span>
            <div role="group" aria-labelledby={cadenceGroupId} className="inline-flex flex-wrap gap-1.5">
              <Button
                type="button"
                size="sm"
                variant={fctCadence === 'per_occurrence' ? 'default' : 'outline'}
                aria-pressed={fctCadence === 'per_occurrence'}
                className="min-h-11"
                onClick={() => setFctCadence('per_occurrence')}
                data-testid="tax-calendar-fct-per-occurrence"
              >
                {t('controls.fctPerOccurrence')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={fctCadence === 'monthly' ? 'default' : 'outline'}
                aria-pressed={fctCadence === 'monthly'}
                className="min-h-11"
                onClick={() => setFctCadence('monthly')}
                data-testid="tax-calendar-fct-monthly"
              >
                {t('controls.fctMonthly')}
              </Button>
            </div>
          </div>

          {hub && (
            <div className="ml-auto flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span className="tabular-nums" data-testid="tax-calendar-range">
                {t('controls.rangeSummary', { from: f.date(hub.from), to: f.date(hub.to) })}
              </span>
            </div>
          )}
        </div>
      </Card>

      {markNotice && (
        <div ref={markNoticeRef} tabIndex={-1} className="mb-4 outline-none" role="status">
          <Notice>{markNotice}</Notice>
        </div>
      )}
      {markDoneMutation.isError && (
        <div ref={markErrorRef} tabIndex={-1} className="mb-4 outline-none" role="alert">
          <ErrorText>{errorMessage(markDoneMutation.error)}</ErrorText>
        </div>
      )}
      {receiptDownloadErr && (
        <div ref={receiptErrRef} tabIndex={-1} className="mb-4 outline-none" role="alert">
          <ErrorText>{receiptDownloadErr}</ErrorText>
        </div>
      )}

      {hubQuery.isError ? (
        <LoadError
          error={hubQuery.error}
          refetch={() => void hubQuery.refetch()}
          isFetching={hubQuery.isFetching}
        />
      ) : hubQuery.isPending || !hub || !kpis ? (
        <TableSkeleton rows={6} columns={6} />
      ) : (
        <>
          {/* Top 4 StatStrip KPIs */}
          <StatStrip columns={4} className="mb-6" data-testid="tax-calendar-kpis">
            <StatCard
              label={t('kpi.overdue')}
              value={
                <span className={cn('tabular-nums', kpis.overdueCount > 0 && 'text-destructive')}>
                  {String(kpis.overdueCount)}
                </span>
              }
              hint={kpis.overdueCount > 0 ? t('kpi.overdueHintAction') : t('kpi.overdueHintClean')}
              active={filter === 'overdue'}
              onClick={() => setFilter((cur) => (cur === 'overdue' ? 'all' : 'overdue'))}
              data-testid="tax-calendar-kpi-overdue"
            />
            <StatCard
              label={t('kpi.dueWithin10d')}
              value={
                <span className={cn('tabular-nums', kpis.dueWithin10dCount > 0 && 'text-warning')}>
                  {String(kpis.dueWithin10dCount)}
                </span>
              }
              hint={t('kpi.dueWithin10dHint')}
              active={filter === 'due_10d'}
              onClick={() => setFilter((cur) => (cur === 'due_10d' ? 'all' : 'due_10d'))}
              data-testid="tax-calendar-kpi-due10d"
            />
            <StatCard
              label={t('kpi.estimatedPayable')}
              value={
                <MoneyText className="text-base sm:text-xl lg:text-2xl">
                  {f.money(kpis.estimatedPayableVnd, 'VND')}
                </MoneyText>
              }
              hint={
                hub.summary.fctOpenCount > 0
                  ? t('kpi.estimatedPayableFctHint', { amount: f.money(hub.summary.estimatedFctOutflowVnd, 'VND') })
                  : t('kpi.estimatedPayableHint')
              }
              className="min-w-0"
              data-testid="tax-calendar-kpi-payable"
            />
            <StatCard
              label={t('kpi.receiptsArchived')}
              value={<span className="tabular-nums">{String(kpis.receiptsArchivedCount)}</span>}
              hint={t('kpi.receiptsArchivedHint', { total: String(hub.summary.totalItems) })}
              active={filter === 'archived'}
              onClick={() => setFilter((cur) => (cur === 'archived' ? 'all' : 'archived'))}
              data-testid="tax-calendar-kpi-receipts"
            />
          </StatStrip>

          {/* Inline Ly Priority & Missing-Evidence Brief (domain CoworkerAttribution card only; zero chat buttons per #1210) */}
          {brief && (
            <ProposalSurface
              as="section"
              proposed={briefAiUsed}
              className="mb-6"
              data-testid="tax-calendar-ly-brief"
              data-ai-mode={briefAiUsed ? 'ai' : 'fallback'}
            >
              <CoworkerAttribution
                coworker="finance"
                title={t('brief.title')}
                titleAs="h2"
                badgeLabel={briefAiUsed ? t('brief.aiBadge') : t('brief.fallbackBadge')}
                badgeVariant={briefAiUsed ? 'proposal' : 'secondary'}
                source={briefAiUsed ? t('brief.sourceAi') : t('brief.sourceFallback')}
                tag={briefAiUsed ? 'ai' : 'rule'}
              />
              <p className="mt-2.5 text-sm leading-relaxed text-foreground" data-testid="tax-calendar-brief-summary">
                {brief.summary}
              </p>
              <div className="mt-3 border-t border-border/70 pt-3">
                <p className="text-xs font-medium text-muted-foreground">{t('brief.topActionsTitle')}</p>
                <ol className="mt-1.5 space-y-2">
                  {brief.topActions.map((action: TaxCalendarBriefAction, idx: number) => {
                    const matchedItem = hub.items.find(
                      (it) => it.obligation === action.obligation && it.period === action.period,
                    );
                    const target = resolveObligationDeepLink(action.obligation, {
                      blockerCount: matchedItem?.blockerCount,
                    });
                    const obLabel = t(`obligations.${action.obligation}`);
                    const periodStr = formatTaxCalendarPeriod(action.period, locale);
                    return (
                      <li
                        key={`${action.obligation}:${action.period}:${idx}`}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted/40 px-3 py-2 text-sm"
                        data-testid={`tax-calendar-brief-action-${idx}`}
                      >
                        <div className="min-w-0 flex-1">
                          <span className="mr-2 font-mono text-xs font-semibold text-muted-foreground tabular-nums">
                            {idx + 1}.
                          </span>
                          <span className="font-medium text-foreground">
                            {obLabel} ({periodStr})
                          </span>
                          <span className="text-muted-foreground">: {action.reason}</span>
                        </div>
                        <DomainDeepLink
                          target={target}
                          slug={slug}
                          className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11 shrink-0')}
                          testId={`tax-calendar-brief-link-${idx}`}
                          ariaLabel={t('brief.openActionAria', { obligation: obLabel, period: periodStr })}
                        >
                          {t(`deepLinkLabel.${target.kind}`)}
                        </DomainDeepLink>
                      </li>
                    );
                  })}
                </ol>
              </div>
            </ProposalSurface>
          )}

          {/* Filter Strip */}
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div role="group" aria-labelledby={filterGroupId} className="flex flex-wrap items-center gap-1.5">
              <span id={filterGroupId} className="sr-only">
                {t('filters.groupLabel')}
              </span>
              {TAX_CALENDAR_FILTERS.map((key) => (
                <Button
                  key={key}
                  type="button"
                  size="sm"
                  variant={filter === key ? 'default' : 'outline'}
                  aria-pressed={filter === key}
                  className="min-h-11"
                  onClick={() => setFilter(key)}
                  data-testid={`tax-calendar-filter-${key}`}
                >
                  {t(`filters.${key}`)}
                </Button>
              ))}
            </div>
            <p className="text-xs text-muted-foreground tabular-nums" data-testid="tax-calendar-row-count">
              {t('table.showingCount', { shown: String(visibleItems.length), total: String(hub.items.length) })}
            </p>
          </div>

          {/* Readiness Table (stacked mobile cards on 360px-390px via DataTable stacked) */}
          {visibleItems.length === 0 ? (
            <Empty title={t('empty.title')} hint={t('empty.hint')} />
          ) : (
            <DataTable
              stacked
              head={[
                t('columns.dueDate'),
                t('columns.obligation'),
                t('columns.period'),
                t('columns.estimatedPayable'),
                t('columns.readiness'),
                t('columns.actions'),
              ]}
              numeric={[3]}
            >
              {visibleItems.map((item: TaxCalendarHubItem) => {
                const obLabel = t(`obligations.${item.obligation}`);
                const periodStr = formatTaxCalendarPeriod(item.period, locale);
                const deepLink = resolveObligationDeepLink(item.obligation, {
                  blockerCount: item.blockerCount,
                });
                const canMarkNow =
                  item.canMark && !item.doneMarked && isMarkableTaxObligation(item.obligation);

                return (
                  <TableRow key={item.id} data-testid={`tax-calendar-row-${item.id}`}>
                    <TableCell data-label={t('columns.dueDate')}>
                      <div className="space-y-1">
                        <p className="font-medium tabular-nums text-foreground">{f.date(item.dueDate)}</p>
                        {item.doneMarked || item.filingStatus !== 'not_filed' ? (
                          <span className="inline-block text-xs text-muted-foreground">
                            {t(`filingStatus.${item.filingStatus}`)}
                          </span>
                        ) : item.overdue ? (
                          <Badge variant="destructive" className="tabular-nums">
                            {tt('overdue', { days: Math.abs(item.daysLeft) })}
                          </Badge>
                        ) : (
                          <span
                            className={cn(
                              'inline-block text-xs tabular-nums',
                              item.daysLeft <= 10 ? 'font-medium text-warning' : 'text-muted-foreground',
                            )}
                          >
                            {tt('daysLeft', { days: item.daysLeft })}
                          </span>
                        )}
                      </div>
                    </TableCell>

                    <TableCell data-label={t('columns.obligation')}>
                      <div className="space-y-1">
                        <p className="font-medium text-foreground">{obLabel}</p>
                        <p className="text-xs text-subtle-foreground">{item.legalBasis}</p>
                        {item.fctMeta && (
                          <p className="text-xs text-muted-foreground tabular-nums">
                            {t('table.fctMetaLine', {
                              count: String(item.fctMeta.assessmentCount),
                              posted: String(item.fctMeta.postedCount),
                              draft: String(item.fctMeta.draftCount),
                              eventDate: f.date(item.fctMeta.eventDate),
                            })}
                          </p>
                        )}
                        {!item.confirmed && (
                          <p className="text-xs text-subtle-foreground">{tt('unconfirmedShort')}</p>
                        )}
                      </div>
                    </TableCell>

                    <TableCell data-label={t('columns.period')} className="tabular-nums text-muted-foreground">
                      {periodStr}
                    </TableCell>

                    <TableCell data-label={t('columns.estimatedPayable')} className="text-right tabular-nums">
                      {item.estimatedAmountVnd !== null ? (
                        <MoneyText>{f.money(item.estimatedAmountVnd, 'VND')}</MoneyText>
                      ) : (
                        <span className="text-muted-foreground">-</span>
                      )}
                    </TableCell>

                    <TableCell data-label={t('columns.readiness')}>
                      <div className="space-y-1.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge
                            variant={readinessBadgeVariant(item.readiness)}
                            data-testid={`tax-calendar-readiness-${item.id}`}
                          >
                            {t(`readiness.${item.readiness}`)}
                          </Badge>
                          {item.blockerCount > 0 && (
                            <Badge variant="destructive" className="tabular-nums">
                              {t('table.blockerBadge', { count: String(item.blockerCount) })}
                            </Badge>
                          )}
                          {item.attentionCount > 0 && (
                            <Badge variant="secondary" className="tabular-nums">
                              {t('table.attentionBadge', { count: String(item.attentionCount) })}
                            </Badge>
                          )}
                        </div>
                        {item.readinessNotes.length > 0 && (
                          <ul className="space-y-0.5 text-xs text-muted-foreground">
                            {item.readinessNotes.map((note, idx) => (
                              <li key={idx}>{note}</li>
                            ))}
                          </ul>
                        )}
                        {item.receipt && (
                          <p className="text-xs text-subtle-foreground tabular-nums">
                            {t('table.receiptSubmittedOn', { date: f.date(item.receipt.submittedOn) })}
                            {item.receipt.receiptNumber ? ` · #${item.receipt.receiptNumber}` : ''}
                          </p>
                        )}
                      </div>
                    </TableCell>

                    <TableCell data-label={t('columns.actions')}>
                      <div className="flex flex-wrap items-center justify-end gap-2">
                        {item.receipt && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="min-h-11"
                            loading={downloadingReceiptId === item.receipt.id}
                            onClick={() => void handleDownloadReceipt(item.receipt!.id)}
                            aria-label={t('actions.downloadReceiptAria', {
                              obligation: obLabel,
                              period: periodStr,
                            })}
                            data-testid={`tax-calendar-download-receipt-${item.id}`}
                          >
                            <NavIcon name="portalList" className="mr-1.5 size-4" aria-hidden="true" />
                            {t('actions.downloadReceipt')}
                          </Button>
                        )}

                        {canMarkNow && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="min-h-11"
                            disabled={markDoneMutation.isPending}
                            loading={markingItemId === item.id && markDoneMutation.isPending}
                            onClick={() =>
                              markDoneMutation.mutate({
                                itemId: item.id,
                                obligation: item.obligation as TaxObligation,
                                period: item.period,
                                legalEntityId: hub.legalEntityId,
                              })
                            }
                            aria-label={t('actions.markDoneAria', {
                              obligation: obLabel,
                              period: periodStr,
                            })}
                            data-testid={`tax-calendar-mark-done-${item.id}`}
                          >
                            {tt('markDone')}
                          </Button>
                        )}

                        <DomainDeepLink
                          target={deepLink}
                          slug={slug}
                          className={cn(buttonVariants({ variant: 'ghost', size: 'sm' }), 'min-h-11')}
                          testId={`tax-calendar-open-${item.id}`}
                          ariaLabel={t('actions.openDetailAria', {
                            obligation: obLabel,
                            period: periodStr,
                          })}
                        >
                          {t(`deepLinkLabel.${deepLink.kind}`)}
                        </DomainDeepLink>
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            </DataTable>
          )}

          {/* Legal & Truncation Footer Notes */}
          <div className="mt-4 space-y-1.5 text-xs text-subtle-foreground">
            {hub.truncated && (
              <p className="font-medium text-warning" role="status" data-testid="tax-calendar-truncated">
                {t('table.truncated')}
              </p>
            )}
            <p>{tt('unconfirmed')}</p>
          </div>
        </>
      )}
    </PageCanvas>
  );
}
