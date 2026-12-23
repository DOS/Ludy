// SPDX-License-Identifier: AGPL-3.0-only
// The panels of the Reports screen (#2435), one for each area whose module runs. Each reads what its own screen reads (the
// inbox's counts, the deal board, the posts' totals, the ad accounts' summaries), with no read of its own, and links to that
// screen for the detail. Nothing is written here. Amounts are decimal strings, shown as the reader's language groups them.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import type { AdAccountView, DealAnalytics, PipelineInsightsResult } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { useFormat } from '../i18n/provider.tsx';
import { adsRange, hasFigures } from '../lib/ads.ts';
import { client, errorMessage, orpc } from '../lib/api.ts';
import { activePipelinesOf, defaultPipelineOf, normalizePipelines } from '../lib/pipelines.ts';
import { pipelineTotals } from '../lib/reports.ts';
import { CoworkerAttribution, ProposalSurface } from './proposal-surface.tsx';
import { CoworkerTelemetrySection } from './coworker-telemetry-section.tsx';
import { SalesTargetCard } from './sales-target-card.tsx';
import { SocialMetrics } from './social-metrics.tsx';
import { ConversationDraftOutcomesPanel } from './conversation-draft-outcomes.tsx';
import { GoalsCard } from './social-goals.tsx';
import { TeamReport } from './social-team-report.tsx';
import { ReportLinks } from './social-report-links.tsx';
import { ReportSchedules } from './social-report-schedules.tsx';
import { useLabels } from './social-labels.tsx';
import { CardSkeleton, DataTable, Empty, ErrorText, MoneyText, TableSkeleton } from './ui.tsx';

function ReportSectionHeader({ title, hint, info, link }: { title: string; hint: string; info?: string | undefined; link: ReactNode }) {
  return (
    <div className="mb-3 flex flex-wrap items-end justify-between gap-x-4 gap-y-1">
      <div>
        <div className="flex items-center gap-1">
          <h2 className="text-base font-semibold text-foreground">{title}</h2>
          {info && (
            <InfoPopover label={title} title={title} side="bottom" align="start">
              {info}
            </InfoPopover>
          )}
        </div>
        <p className="text-xs text-subtle-foreground">{hint}</p>
      </div>
      <div className="text-sm">{link}</div>
    </div>
  );
}

const linkClass = 'text-link hover:underline';

// The conversations of the org now, by state: what the inbox's tabs count.
export function ConversationsPanel({ slug }: { slug: string }) {
  const t = useTranslations('reports.conversations');
  const f = useFormat();
  const counts = useQuery(orpc.conversations.counts.queryOptions({ input: {} }));
  return (
    <div className="space-y-6">
      <section aria-label={t('title')}>
        <ReportSectionHeader
          title={t('title')}
          hint={t('hint')}
          link={
            <Link to="/$slug/social/inbox" params={{ slug }} className={linkClass}>
              {t('open')}
            </Link>
          }
        />
        {counts.error ? (
          <ErrorText>{errorMessage(counts.error)}</ErrorText>
        ) : !counts.data ? (
          <CardSkeleton />
        ) : (
          <StatStrip columns={4}>
            <StatCard label={t('new')} value={f.number(counts.data.new)} />
            <StatCard label={t('pending')} value={f.number(counts.data.pending)} />
            <StatCard label={t('resolved')} value={f.number(counts.data.resolved)} />
            <StatCard label={t('unread')} value={f.number(counts.data.unread)} />
          </StatStrip>
        )}
      </section>
      <ConversationDraftOutcomesPanel />
    </div>
  );
}

const SALES_PERIODS = ['30', '90', '365'] as const;

function SalesAnalyticsSection({
  analytics,
  period,
  onPeriodChange,
  pipelineId,
}: {
  analytics: DealAnalytics;
  period: (typeof SALES_PERIODS)[number];
  onPeriodChange: (next: (typeof SALES_PERIODS)[number]) => void;
  pipelineId?: string | undefined;
}) {
  const t = useTranslations('reports.sales');
  const f = useFormat();
  const days = Number(period) as 30 | 90 | 365;
  const insightsKey = `${pipelineId ?? 'default'}:${days}`;
  const [insightsByKey, setInsightsByKey] = useState<Partial<Record<string, PipelineInsightsResult>>>({});
  const [errorByKey, setErrorByKey] = useState<Partial<Record<string, unknown>>>({});
  const askInsights = useMutation({
    mutationFn: (req: { key: string; days: 30 | 90 | 365; pipelineId?: string | undefined }) =>
      client.crm.deals.insights({ days: req.days, ...(req.pipelineId ? { pipelineId: req.pipelineId } : {}) }),
    onMutate: (req) => {
      setErrorByKey((prev) => {
        const next = { ...prev };
        delete next[req.key];
        return next;
      });
    },
    onSuccess: (res, req) => {
      setInsightsByKey((prev) => ({ ...prev, [req.key]: res }));
    },
    onError: (err, req) => {
      setErrorByKey((prev) => ({ ...prev, [req.key]: err }));
    },
  });
  const insightsResult = insightsByKey[insightsKey] ?? null;
  const insightsError = errorByKey[insightsKey];
  const pct = (value: number | null) => (value === null ? t('dash') : t('pct', { value: f.number(value) }));
  const maxReached = Math.max(1, ...analytics.funnel.map((r) => r.reachedCount));

  return (
    <div className="space-y-4 pt-2" data-testid="sales-funnel-analytics">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <div className="flex items-center gap-1">
            <h3 className="text-sm font-semibold text-foreground">{t('analyticsTitle')}</h3>
            <InfoPopover label={t('analyticsTitle')} title={t('analyticsTitle')} side="bottom" align="start">
              {t('cohortNote')}
            </InfoPopover>
          </div>
          <p className="text-xs text-subtle-foreground">{t('analyticsHint')}</p>
        </div>
        <NativeSelect
          aria-label={t('period')}
          className="min-h-11 w-auto md:min-h-8"
          value={period}
          onChange={(e) => {
            onPeriodChange(e.target.value as (typeof SALES_PERIODS)[number]);
          }}
          data-testid="sales-analytics-period"
        >
          {SALES_PERIODS.map((p) => (
            <option key={p} value={p}>
              {t(`periods.${p}`)}
            </option>
          ))}
        </NativeSelect>
      </div>

      {analytics.totalDeals === 0 ? (
        <div className="space-y-2">
          {(analytics.otherCurrencyCount ?? 0) > 0 && (
            <p data-testid="sales-analytics-other-currency-notice" role="status" className="text-xs text-muted-foreground">
              {t('otherCurrencyNotice', {
                currency: analytics.currency ?? 'VND',
                count: analytics.otherCurrencyCount ?? 0,
                currencies: (analytics.otherCurrencies ?? []).join(', '),
              })}
            </p>
          )}
          <Empty title={t('empty')} hint={t('emptyHint')} />
        </div>
      ) : (
        <>
          {(analytics.otherCurrencyCount ?? 0) > 0 && (
            <p data-testid="sales-analytics-other-currency-notice" role="status" className="text-xs text-muted-foreground">
              {t('otherCurrencyNotice', {
                currency: analytics.currency ?? 'VND',
                count: analytics.otherCurrencyCount ?? 0,
                currencies: (analytics.otherCurrencies ?? []).join(', '),
              })}
            </p>
          )}
          <StatStrip columns={3} className="grid-cols-1 sm:grid-cols-3">
            <StatCard
              label={t('funnelDeals')}
              value={<MoneyText>{f.money(analytics.totalAmount, analytics.currency ?? 'VND')}</MoneyText>}
              hint={t('dealCount', { count: analytics.totalDeals })}
            />
            <StatCard
              label={t('winRate')}
              value={pct(analytics.winRatePct)}
              hint={t('wonLostRatio', { won: f.number(analytics.wonCount), lost: f.number(analytics.lostCount) })}
            />
            <StatCard
              label={t('avgCycle')}
              value={analytics.avgCycleDays === null ? t('dash') : t('cycleDays', { days: f.number(analytics.avgCycleDays) })}
            />
          </StatStrip>

          {analytics.funnel.length > 0 && (
            <div className="space-y-2">
              <h4 className="text-xs font-semibold text-subtle-foreground">{t('funnelHeading')}</h4>
              <DataTable head={[t('stage'), t('reached'), t('currentInStage'), t('amount'), t('stepConv'), t('topConv')]} numeric={[1, 2, 3, 4, 5]}>
                {analytics.funnel.map((row) => {
                  const barPct = Math.min(100, Math.max(0, row.conversionFromTopPct ?? Math.round((row.reachedCount / maxReached) * 100)));
                  return (
                    <TableRow key={row.stageId} data-testid="sales-funnel-row">
                      <TableCell className="text-sm">
                        <span>{row.name}</span>
                        <div aria-hidden="true" className="mt-1 h-1.5 w-full max-w-36 overflow-hidden rounded-full bg-muted">
                          <div
                            className="h-full origin-left rounded-full bg-primary motion-safe:transition-transform motion-safe:duration-300 motion-safe:ease-out motion-safe:starting:scale-x-0"
                            style={{ width: `${barPct}%` }}
                          />
                        </div>
                      </TableCell>
                      <TableCell className="text-right text-sm tabular-nums">{f.number(row.reachedCount)}</TableCell>
                      <TableCell className="text-right text-sm tabular-nums">{f.number(row.currentCount)}</TableCell>
                      <TableCell className="text-right text-sm tabular-nums">{f.money(row.reachedAmount, analytics.currency ?? 'VND')}</TableCell>
                      <TableCell className="text-right text-sm tabular-nums">{pct(row.conversionFromPrevPct)}</TableCell>
                      <TableCell className="text-right text-sm tabular-nums">{pct(row.conversionFromTopPct)}</TableCell>
                    </TableRow>
                  );
                })}
              </DataTable>
            </div>
          )}

          <div className="space-y-2">
            <h4 className="text-xs font-semibold text-subtle-foreground">{t('lostReasonsHeading')}</h4>
            {analytics.lostReasons.length === 0 ? (
              <div data-testid="sales-lost-reasons-empty">
                <Empty compact title={t('lostReasonsEmpty')} />
              </div>
            ) : (
              <DataTable head={[t('lostReasonCol'), t('lostCategoryCol'), t('deals'), t('amount'), t('lostShareCol')]} numeric={[2, 3, 4]}>
                {analytics.lostReasons.map((item, idx) => (
                  <TableRow key={`${item.category}-${item.reason ?? 'none'}-${idx}`} data-testid="sales-lost-reason-row">
                    <TableCell className="text-sm">{item.reason ?? t('lostReasonUnspecified')}</TableCell>
                    <TableCell className="text-sm">
                      <Badge variant="secondary">{t(`lostCategories.${item.category}`)}</Badge>
                    </TableCell>
                    <TableCell className="text-right text-sm tabular-nums">{f.number(item.count)}</TableCell>
                    <TableCell className="text-right text-sm tabular-nums">{f.money(item.amount, analytics.currency ?? 'VND')}</TableCell>
                    <TableCell className="text-right text-sm tabular-nums">{t('pct', { value: f.number(item.sharePct) })}</TableCell>
                  </TableRow>
                ))}
              </DataTable>
            )}
          </div>

          <Card className="block space-y-2 p-4" data-testid="sales-pipeline-insights">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm font-medium text-foreground">{t('insights.title')}</p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 md:min-h-8"
                loading={askInsights.isPending}
                disabled={askInsights.isPending}
                onClick={() => askInsights.mutate({ key: insightsKey, days, pipelineId })}
                data-testid="sales-insights-ask"
              >
                {t('insights.button')}
              </Button>
            </div>
            {insightsError != null && <ErrorText>{errorMessage(insightsError)}</ErrorText>}
            {insightsResult && (
              <div className="space-y-2" data-testid="sales-insights-result" data-state={insightsResult.ai}>
                <p className="text-xs text-subtle-foreground" role="status">{t(`insights.state.${insightsResult.ai}`)}</p>
                {insightsResult.ai === 'ok' && insightsResult.summary && (
                  <ProposalSurface proposed={true} className="space-y-2">
                    <CoworkerAttribution coworker="sales" badgeLabel={t('insights.badge')} tag="ai" />
                    <p className="font-medium text-foreground">{insightsResult.summary}</p>
                    {insightsResult.takeaways.length > 0 && (
                      <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
                        {insightsResult.takeaways.map((tip, i) => (
                          <li key={i}>{tip}</li>
                        ))}
                      </ul>
                    )}
                  </ProposalSurface>
                )}
              </div>
            )}
          </Card>
        </>
      )}
    </div>
  );
}

// The pipeline as the deal board holds it: the open deals, and what was won and lost in the last 30 days, then each stage,
// paired with the configurable 30/90/365d conversion funnel & lost-reason breakdown.
export function SalesPanel({ slug }: { slug: string }) {
  const t = useTranslations('reports.sales');
  const tDeals = useTranslations('deals');
  const f = useFormat();
  const [period, setPeriod] = useState<(typeof SALES_PERIODS)[number]>('90');
  const days = Number(period) as 30 | 90 | 365;
  const pipelinesQuery = useQuery(orpc.crm.pipeline.list.queryOptions({ input: {} }));
  const activePipelines = activePipelinesOf(normalizePipelines(pipelinesQuery.data));
  const hasMultiplePipelines = activePipelines.length >= 2;
  const defaultPipeline = defaultPipelineOf(activePipelines);
  const [pickedPipelineId, setPickedPipelineId] = useState<string | null>(null);
  // Always scope both board and analytics to the selected or sole active (default) pipeline so closed deals
  // in archived pipelines do not skew analytics against headline board totals (#12026).
  const scopedPipelineId = hasMultiplePipelines
    ? (pickedPipelineId && activePipelines.some((p) => p.id === pickedPipelineId) ? pickedPipelineId : (defaultPipeline?.id ?? undefined))
    : (defaultPipeline?.id ?? undefined);
  const pipelineScopeReady = !pipelinesQuery.isPending;
  const board = useQuery({
    ...orpc.crm.deals.board.queryOptions({ input: scopedPipelineId ? { pipelineId: scopedPipelineId } : {} }),
    enabled: pipelineScopeReady,
  });
  const analytics = useQuery({
    ...orpc.crm.deals.analytics.queryOptions({ input: scopedPipelineId ? { days, pipelineId: scopedPipelineId } : { days } }),
    enabled: pipelineScopeReady,
  });
  const link = (
    <div className="flex flex-wrap items-center gap-2">
      {hasMultiplePipelines && (
        <NativeSelect
          size="sm"
          aria-label={tDeals('pipeline.switcherLabel')}
          data-testid="reports-sales-pipeline-select"
          value={scopedPipelineId ?? ''}
          onChange={(e) => setPickedPipelineId(e.target.value || null)}
        >
          {activePipelines.map((pl) => (
            <option key={pl.id} value={pl.id}>
              {pl.name}
            </option>
          ))}
        </NativeSelect>
      )}
      <Link to="/$slug/deals" params={{ slug }} className={linkClass}>
        {t('open')}
      </Link>
    </div>
  );
  const columns = board.data?.columns ?? [];
  const totals = pipelineTotals(columns);
  const dealCount = totals.open.deals + totals.won.deals + totals.lost.deals;

  return (
    <section aria-label={t('title')}>
      <ReportSectionHeader title={t('title')} hint={t('hint')} info={t('closedNote')} link={link} />
      {board.error && !analytics.data ? (
        <ErrorText>{errorMessage(board.error)}</ErrorText>
      ) : !board.data && !analytics.data ? (
        <div className="space-y-4">
          <CardSkeleton />
          <TableSkeleton columns={3} />
        </div>
      ) : dealCount === 0 && !analytics.data && !analytics.error ? (
        <Empty title={t('empty')} hint={t('emptyHint')} />
      ) : (
        <div className="space-y-4">
          {board.data && dealCount > 0 && (
            <>
              {(board.data.otherCurrencyCount ?? 0) > 0 && (
                <p data-testid="sales-board-other-currency-notice" role="status" className="text-xs text-muted-foreground">
                  {t('otherCurrencyNotice', {
                    currency: board.data.currency ?? 'VND',
                    count: board.data.otherCurrencyCount ?? 0,
                    currencies: (board.data.otherCurrencies ?? []).join(', '),
                  })}
                </p>
              )}
              <StatStrip columns={3} className="grid-cols-1 sm:grid-cols-3">
                <StatCard
                  label={t('openDeals')}
                  value={<MoneyText>{f.money(totals.open.amount, board.data.currency ?? 'VND')}</MoneyText>}
                  hint={t('dealCount', { count: totals.open.deals })}
                />
                <StatCard
                  label={t('won')}
                  value={<MoneyText>{f.money(totals.won.amount, board.data.currency ?? 'VND')}</MoneyText>}
                  hint={t('dealCount', { count: totals.won.deals })}
                />
                <StatCard
                  label={t('lost')}
                  value={<MoneyText>{f.money(totals.lost.amount, board.data.currency ?? 'VND')}</MoneyText>}
                  hint={t('dealCount', { count: totals.lost.deals })}
                />
              </StatStrip>
              <DataTable head={[t('stage'), t('deals'), t('amount')]} numeric={[1, 2]}>
                {columns.map((column) => (
                  <TableRow key={column.stage.id}>
                    <TableCell className="text-sm">{column.stage.name}</TableCell>
                    <TableCell className="text-right text-sm tabular-nums">{f.number(column.count)}</TableCell>
                    <TableCell className="text-right text-sm tabular-nums">{f.money(column.total, board.data.currency ?? 'VND')}</TableCell>
                  </TableRow>
                ))}
              </DataTable>
            </>
          )}
          {analytics.error ? (
            <ErrorText>{errorMessage(analytics.error)}</ErrorText>
          ) : analytics.data ? (
            <SalesAnalyticsSection analytics={analytics.data} period={period} onPeriodChange={setPeriod} pipelineId={scopedPipelineId} />
          ) : null}
        </div>
      )}
      <div className="mt-4">
        <SalesTargetCard />
      </div>
      <div className="mt-4">
        <CoworkerTelemetrySection />
      </div>
    </section>
  );
}

// The quotes by status (#2699): how many were sent, accepted and declined, what each is worth, and how many still wait for an answer, over a period the person picks.
// The server summed every amount as a decimal string; nothing is added here.
const QUOTE_PERIODS = ['30', '90', '365', 'all'] as const;
export function QuotesPanel({ slug }: { slug: string }) {
  const t = useTranslations('reports.quotes');
  const f = useFormat();
  const [period, setPeriod] = useState<(typeof QUOTE_PERIODS)[number]>('90');
  const days = period === 'all' ? null : (Number(period) as 30 | 90 | 365);
  const org = useQuery(orpc.org.get.queryOptions());
  const report = useQuery(orpc.crm.quotes.report.queryOptions({ input: { days } }));
  const orgBaseCurrency = org.data?.baseCurrency ?? 'VND';
  const link = (
    <Link to="/$slug/deals" params={{ slug }} className={linkClass}>
      {t('open')}
    </Link>
  );
  const of = (status: string) => report.data?.byStatus.find((s) => s.status === status);
  const reportCurrency = report.data?.currency ?? orgBaseCurrency;
  const currencyGroups = report.data?.byCurrency ?? [];
  const isMixedCurrencies = Boolean(report.data?.mixedCurrencies && currencyGroups.length > 1);
  // Dimensionless counts sum safely across currencies; monetary totals stay grouped per currency so a zero-base-currency mixed report never appears empty.
  const countOfStatus = (status: string): number => {
    if (!report.data) return 0;
    if (!isMixedCurrencies) return of(status)?.count ?? 0;
    return currencyGroups.reduce((n, g) => n + (g.byStatus.find((s) => s.status === status)?.count ?? 0), 0);
  };
  const sentCount = !report.data
    ? 0
    : !isMixedCurrencies
      ? report.data.sent.count
      : currencyGroups.reduce((n, g) => n + g.sent.count, 0);
  const total = !report.data
    ? 0
    : !isMixedCurrencies
      ? report.data.byStatus.reduce((n, s) => n + s.count, 0)
      : currencyGroups.reduce((n, g) => n + g.byStatus.reduce((gn, s) => gn + s.count, 0), 0);
  const formatSentTotal = (): string => {
    if (!report.data) return f.money('0', reportCurrency);
    if (!isMixedCurrencies) return f.money(report.data.sent.total, reportCurrency);
    const parts = currencyGroups.filter((g) => g.sent.count > 0).map((g) => f.money(g.sent.total, g.currency));
    return parts.length > 0 ? parts.join(' · ') : f.money('0', orgBaseCurrency);
  };
  const formatStatusTotal = (status: string, singleTotal: string): string => {
    if (!isMixedCurrencies) return f.money(singleTotal, reportCurrency);
    const parts = currencyGroups
      .map((g) => ({ currency: g.currency, row: g.byStatus.find((s) => s.status === status) }))
      .filter((entry): entry is { currency: string; row: NonNullable<typeof entry.row> } => Boolean(entry.row && entry.row.count > 0))
      .map((entry) => f.money(entry.row.total, entry.currency));
    return parts.length > 0 ? parts.join(' · ') : f.money('0', orgBaseCurrency);
  };
  return (
    <section aria-label={t('title')}>
      <ReportSectionHeader title={t('title')} hint={t('hint')} info={t('note')} link={link} />
      <div className="mb-3 max-w-xs">
        <label htmlFor="quote-report-period" className="mb-1 block text-xs text-subtle-foreground">
          {t('period')}
        </label>
        <NativeSelect id="quote-report-period" className="w-full" value={period} onChange={(e) => setPeriod(e.target.value as (typeof QUOTE_PERIODS)[number])}>
          {QUOTE_PERIODS.map((p) => (
            <option key={p} value={p}>
              {t(`periods.${p}`)}
            </option>
          ))}
        </NativeSelect>
      </div>
      {report.error ? (
        <ErrorText>{errorMessage(report.error)}</ErrorText>
      ) : !report.data ? (
        <div className="space-y-4">
          <CardSkeleton />
          <TableSkeleton columns={3} />
        </div>
      ) : total === 0 ? (
        <Empty title={t('empty')} hint={t('emptyHint')} />
      ) : (
        <div className="space-y-4">
          <StatStrip columns={4}>
            <StatCard
              density="compact"
              label={t('sent')}
              value={<MoneyText>{formatSentTotal()}</MoneyText>}
              hint={t('count', { count: sentCount })}
            />
            <StatCard
              density="compact"
              label={t('waiting')}
              value={<MoneyText>{formatStatusTotal('sent', of('sent')?.total ?? '0')}</MoneyText>}
              hint={t('count', { count: countOfStatus('sent') })}
            />
            <StatCard
              density="compact"
              label={t('accepted')}
              value={<MoneyText>{formatStatusTotal('accepted', of('accepted')?.total ?? '0')}</MoneyText>}
              hint={t('count', { count: countOfStatus('accepted') })}
            />
            <StatCard
              density="compact"
              label={t('declined')}
              value={<MoneyText>{formatStatusTotal('declined', of('declined')?.total ?? '0')}</MoneyText>}
              hint={t('count', { count: countOfStatus('declined') })}
            />
          </StatStrip>
          <DataTable head={[t('status'), t('quotes'), t('amount')]} numeric={[1, 2]}>
            {report.data.byStatus.map((s) => (
              <TableRow key={s.status}>
                <TableCell className="text-sm">{t(`statuses.${s.status}`)}</TableCell>
                <TableCell className="text-right text-sm tabular-nums">{f.number(countOfStatus(s.status))}</TableCell>
                <TableCell className="text-right text-sm tabular-nums">{formatStatusTotal(s.status, s.total)}</TableCell>
              </TableRow>
            ))}
          </DataTable>
        </div>
      )}
    </section>
  );
}

// How the posts that went out did, and what goes with the figures (#3658): the one place for them. The window (7, 30 or 90 days),
// the totals against the period before, the channels, the best posts and the CSV export; the monthly goals, the team report,
// the links for clients and the e-mail schedules under them. The Posts screen keeps a line and a link here.
// labelId and onLabel: the label the report is limited to, kept in the address by the screen.
export function PostsPanel({ slug, labelId = '', onLabel = () => undefined }: { slug: string; labelId?: string | undefined; onLabel?: (label: string) => void }) {
  const t = useTranslations('reports.posts');
  const ts = useTranslations('social');
  const channels = useQuery(orpc.channels.list.queryOptions({ input: {} }));
  const labels = useLabels();
  // The empty report's one action is for whoever can use it (#3654): writing needs a role that writes and a channel; a viewer gets none.
  const me = useQuery(orpc.me.get.queryOptions());
  const role = me.data?.orgs.find((o) => o.slug === slug)?.role;
  const canWrite = role === 'owner' || role === 'admin' || role === 'member';
  const canConnect = role === 'owner' || role === 'admin';
  const noChannels = channels.isSuccess && channels.data.length === 0;
  const names = new Map((channels.data ?? []).map((c) => [c.id, c.displayName]));
  const labelList = labels.data ?? [];
  const title = t('title');
  const action = !canWrite ? undefined : noChannels ? (
    canConnect ? (
      <Link to="/$slug/social/channels" params={{ slug }} className={buttonVariants({ size: 'lg' })}>
        {ts('connectFirst')}
      </Link>
    ) : undefined
  ) : (
    <Link to="/$slug/social/new" params={{ slug }} className={buttonVariants({ size: 'lg' })}>
      {ts('compose')}
    </Link>
  );
  return (
    <section aria-label={title} data-testid="reports-posts" className="space-y-4">
      <ReportSectionHeader
        title={title}
        hint={t('hint')}
        link={
          <Link to="/$slug/social" params={{ slug }} className={linkClass}>
            {t('open')}
          </Link>
        }
      />
      {(labelList.length > 0 || labelId !== '') && (
        <label className="block text-xs">
          <span className="text-subtle-foreground">{ts('filters.label')}</span>
          <NativeSelect className="mt-1 w-48" value={labelId} onChange={(e) => onLabel(e.target.value)}>
            <option value="">{ts('filters.allLabels')}</option>
            {labelList.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
              </option>
            ))}
          </NativeSelect>
        </label>
      )}
      <SocialMetrics slug={slug} names={names} labelId={labelId || undefined} action={action} />
      <GoalsCard channels={channels.data ?? []} />
      <TeamReport key={slug} />
      <ReportLinks channels={channels.data ?? []} />
      <ReportSchedules channels={channels.data ?? []} />
    </section>
  );
}

// One ad account's figures for this month, in the account's own currency: no figure is converted between accounts.
function AdsRow({ account }: { account: AdAccountView }) {
  const t = useTranslations('reports.ads');
  const common = useTranslations('common');
  const f = useFormat();
  const ready = hasFigures(account);
  const days = adsRange('thisMonth', account.timeZone, new Date());
  const summary = useQuery({ ...orpc.ads.summary.queryOptions({ input: { adAccountId: account.id, from: days.from, to: days.to } }), enabled: ready });
  const currency = account.currency ?? '';
  const total = summary.data?.total;
  const cell = (value: ReactNode) => <TableCell className="text-right text-sm tabular-nums">{value}</TableCell>;
  return (
    <TableRow aria-busy={ready && !summary.error && !total ? true : undefined}>
      <TableCell className="text-sm font-medium text-foreground">{account.name}</TableCell>
      {!ready ? (
        <TableCell colSpan={4} className="text-sm text-muted-foreground">
          {t('noFigures')}
        </TableCell>
      ) : summary.error ? (
        <TableCell colSpan={4} className="text-sm text-destructive">
          {errorMessage(summary.error)}
        </TableCell>
      ) : !total ? (
        <>
          {[0, 1, 2, 3].map((i) => (
            <TableCell key={i} className="text-right">
              {i === 0 && <span className="sr-only">{common('loading')}</span>}
              <Skeleton className="ml-auto h-3.5 w-16" />
            </TableCell>
          ))}
        </>
      ) : (
        <>
          {cell(f.money(total.spend, currency))}
          {cell(f.number(total.impressions))}
          {cell(f.number(total.clicks))}
          {cell(summary.data?.resultKind && total.results !== null ? f.number(total.results) : '-')}
        </>
      )}
    </TableRow>
  );
}

// The org's ad accounts and what they spent and got this month, one row each.
export function AdsPanel({ slug }: { slug: string }) {
  const t = useTranslations('reports.ads');
  const ta = useTranslations('ads');
  const accounts = useQuery(orpc.ads.accounts.queryOptions());
  return (
    <section aria-label={t('title')}>
      <ReportSectionHeader
        title={t('title')}
        hint={t('hint')}
        link={
          <Link to="/$slug/ads" params={{ slug }} className={linkClass}>
            {t('open')}
          </Link>
        }
      />
      {accounts.error ? (
        <ErrorText>{errorMessage(accounts.error)}</ErrorText>
      ) : !accounts.data ? (
        <TableSkeleton columns={5} />
      ) : accounts.data.length === 0 ? (
        <Empty title={t('empty')} hint={t('emptyHint')} />
      ) : (
        <DataTable head={[t('account'), ta('totals.spend'), ta('totals.impressions'), ta('totals.clicks'), ta('totals.results')]} numeric={[1, 2, 3, 4]}>
          {accounts.data.map((account) => (
            <AdsRow key={account.id} account={account} />
          ))}
        </DataTable>
      )}
    </section>
  );
}
