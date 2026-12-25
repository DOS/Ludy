// SPDX-License-Identifier: AGPL-3.0-only
// Cross-Channel Attribution and UTM-to-Revenue Funnel Report panel (#12390, Wave F4):
// - Lives under Engage -> Reports -> Sources & ROI (`/$slug/reports?area=attribution`).
// - Supports bounded date ranges (30/90/365d), first-touch vs last-touch model toggle, channel filter,
//   multi-currency safe confirmed sales order revenue rollup, optional connected ad spend/ROAS,
//   formula-safe CSV export, and the marketing coworker read-only Monthly Channel-Mix Brief with 100% deterministic AI-off fallback.
// - Strictly honors Vy-only chat rule: zero coworker chat buttons or drawers.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  ATTRIBUTION_SOURCE_KINDS,
  buildAttributionReportCsv,
  type AttributionBriefResult,
  type AttributionChannelRow,
  type AttributionDays,
  type AttributionModel,
  type AttributionSourceKind,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { brandFileName } from '../i18n/brand.ts';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc } from '../lib/api.ts';
import { CoworkerAttribution, ProposalSurface } from './proposal-surface.tsx';
import { CardSkeleton, DataTable, Empty, ErrorText, MoneyText, TableSkeleton } from './ui.tsx';

const PERIODS: readonly AttributionDays[] = [30, 90, 365];
const MODELS: readonly AttributionModel[] = ['first', 'last'];

function downloadCsv(filename: string, csvText: string) {
  const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

function formatUtmSubline(row: AttributionChannelRow): string | null {
  const parts: string[] = [];
  if (row.utmSource) parts.push(`source=${row.utmSource}`);
  if (row.utmMedium) parts.push(`medium=${row.utmMedium}`);
  if (row.utmCampaign) parts.push(`campaign=${row.utmCampaign}`);
  return parts.length > 0 ? parts.join(' · ') : null;
}

export function AttributionReportPanel({ slug }: { slug: string }) {
  const t = useTranslations('reports.attribution');
  const f = useFormat();
  const { locale } = useLocaleSetting();
  const [days, setDays] = useState<AttributionDays>(30);
  const [model, setModel] = useState<AttributionModel>('first');
  const [sourceFilter, setSourceFilter] = useState<'all' | AttributionSourceKind>('all');
  const [briefByKey, setBriefByKey] = useState<Partial<Record<string, AttributionBriefResult>>>({});
  const [briefErrorByKey, setBriefErrorByKey] = useState<Partial<Record<string, unknown>>>({});

  const org = useQuery(orpc.org.get.queryOptions());
  const canGenerateBrief = org.data !== undefined && org.data.role !== 'viewer';

  const reportInput = {
    days,
    model,
    ...(sourceFilter !== 'all' ? { sourceKind: sourceFilter } : {}),
  };
  const reportQuery = useQuery(orpc.crm.attribution.report.queryOptions({ input: reportInput }));

  const briefKey = `${days}:${model}:${locale}`;
  const briefMutation = useMutation({
    mutationFn: (req: {
      key: string;
      days: AttributionDays;
      model: AttributionModel;
      language: 'vi' | 'en';
    }) =>
      client.crm.attribution.brief({
        days: req.days,
        model: req.model,
        language: req.language,
      }),
    onMutate: (req) => {
      setBriefErrorByKey((prev) => {
        const next = { ...prev };
        delete next[req.key];
        return next;
      });
    },
    onSuccess: (res, req) => {
      setBriefByKey((prev) => ({ ...prev, [req.key]: res }));
    },
    onError: (err, req) => {
      setBriefErrorByKey((prev) => ({ ...prev, [req.key]: err }));
    },
  });

  const report = reportQuery.data;
  const briefResult = briefByKey[briefKey] ?? null;
  const briefError = briefErrorByKey[briefKey];

  const handleExportCsv = () => {
    if (!report) return;
    const csv = buildAttributionReportCsv(
      report,
      {
        sourceKind: t('cols.channel'),
        utmSource: t('cols.utmSource'),
        utmMedium: t('cols.utmMedium'),
        utmCampaign: t('cols.utmCampaign'),
        leads: t('cols.leads'),
        deals: t('cols.deals'),
        wonDeals: t('cols.won'),
        conversionPct: t('cols.conversion'),
        currency: t('cols.currency'),
        revenue: t('cols.revenue'),
        adSpend: t('cols.adSpend'),
        roas: t('cols.roas'),
      },
      (kind) => t(`sourceKinds.${kind}`),
    );
    const filename = brandFileName(`ludy-attribution-${slug}-${report.model}-${report.days}d.csv`);
    downloadCsv(filename, csv);
  };

  const hasData = report !== undefined && (report.rows.length > 0 || report.totals.leads > 0 || report.totals.deals > 0);
  const showAdsColumns = Boolean(report?.hasConnectedAds);

  return (
    <section aria-label={t('title')} className="space-y-6" data-testid="attribution-report-panel">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <div className="flex items-center gap-1">
            <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
            <InfoPopover label={t('title')} title={t('title')} side="bottom" align="start">
              {t('methodologyNote')}
            </InfoPopover>
          </div>
          <p className="text-xs text-subtle-foreground">{t('subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link
            to="/$slug/deals"
            params={{ slug }}
            className="inline-flex min-h-11 items-center text-sm text-link hover:underline md:min-h-9"
          >
            {t('openDeals')}
          </Link>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 md:min-h-9"
            disabled={!report || !hasData}
            onClick={handleExportCsv}
            data-testid="attribution-export-csv"
          >
            {t('exportCsv')}
          </Button>
        </div>
      </div>

      {/* Controls: date range, attribution model, channel filter */}
      <div className="flex flex-wrap items-center gap-3" role="toolbar" aria-label={t('filtersLabel')}>
        <div className="inline-flex rounded-lg border border-border bg-card p-0.5" role="group" aria-label={t('periodLabel')}>
          {PERIODS.map((p) => (
            <Button
              key={p}
              type="button"
              size="sm"
              variant={days === p ? 'secondary' : 'ghost'}
              aria-pressed={days === p}
              className="min-h-11 px-3 md:min-h-8"
              onClick={() => setDays(p)}
              data-testid={`attribution-period-${p}`}
            >
              {t(`periods.${p}`)}
            </Button>
          ))}
        </div>

        <div className="inline-flex rounded-lg border border-border bg-card p-0.5" role="group" aria-label={t('modelLabel')}>
          {MODELS.map((m) => (
            <Button
              key={m}
              type="button"
              size="sm"
              variant={model === m ? 'secondary' : 'ghost'}
              aria-pressed={model === m}
              className="min-h-11 px-3 md:min-h-8"
              onClick={() => setModel(m)}
              data-testid={`attribution-model-${m}`}
            >
              {t(`models.${m}`)}
            </Button>
          ))}
        </div>

        <NativeSelect
          aria-label={t('sourceFilterLabel')}
          className="min-h-11 w-auto md:min-h-9"
          value={sourceFilter}
          onChange={(e) => setSourceFilter(e.target.value as 'all' | AttributionSourceKind)}
          data-testid="attribution-source-filter"
        >
          <option value="all">{t('allSources')}</option>
          {ATTRIBUTION_SOURCE_KINDS.map((kind) => (
            <option key={kind} value={kind}>
              {t(`sourceKinds.${kind}`)}
            </option>
          ))}
        </NativeSelect>
      </div>

      {reportQuery.error ? (
        <ErrorText>{errorMessage(reportQuery.error)}</ErrorText>
      ) : !report ? (
        <div className="space-y-4">
          <CardSkeleton />
          <TableSkeleton columns={6} />
        </div>
      ) : !hasData ? (
        <Empty title={t('emptyTitle')} hint={t('emptyHint')} />
      ) : (
        <>
          <StatStrip columns={4}>
            <StatCard label={t('kpi.leads')} value={f.number(report.totals.leads)} />
            <StatCard label={t('kpi.deals')} value={f.number(report.totals.deals)} />
            <StatCard
              label={t('kpi.wonDeals')}
              value={f.number(report.totals.wonDeals)}
              hint={t('kpi.conversionHint', { pct: `${report.totals.conversionPct}%` })}
            />
            <StatCard
              label={t('kpi.revenue')}
              value={
                report.totals.revenueByCurrency.length === 0 ? (
                  t('dash')
                ) : (
                  <div className="space-y-0.5">
                    {report.totals.revenueByCurrency.map((rev) => (
                      <div key={rev.currency}>
                        <MoneyText>{f.money(rev.revenue, rev.currency)}</MoneyText>
                      </div>
                    ))}
                  </div>
                )
              }
            />
          </StatStrip>

          {showAdsColumns && report.totals.adSpendByCurrency.length > 0 && (
            <StatStrip columns={2}>
              <StatCard
                label={t('kpi.adSpend')}
                value={
                  <div className="space-y-0.5">
                    {report.totals.adSpendByCurrency.map((sp) => (
                      <div key={sp.currency}>
                        <MoneyText>{f.money(sp.spend, sp.currency)}</MoneyText>
                      </div>
                    ))}
                  </div>
                }
              />
            </StatStrip>
          )}

          <div className="space-y-2">
            <h3 className="text-sm font-semibold text-foreground">{t('tableHeading')}</h3>
            {report.truncated && (
              <p className="text-xs text-subtle-foreground" data-testid="attribution-truncated-notice">
                {t('truncatedNotice')}
              </p>
            )}
            <DataTable
              head={
                showAdsColumns
                  ? [
                      t('cols.channel'),
                      t('cols.leads'),
                      t('cols.deals'),
                      t('cols.won'),
                      t('cols.conversion'),
                      t('cols.revenue'),
                      t('cols.adSpend'),
                      t('cols.roas'),
                    ]
                  : [
                      t('cols.channel'),
                      t('cols.leads'),
                      t('cols.deals'),
                      t('cols.won'),
                      t('cols.conversion'),
                      t('cols.revenue'),
                    ]
              }
              numeric={showAdsColumns ? [1, 2, 3, 4, 5, 6, 7] : [1, 2, 3, 4, 5]}
            >
              {report.rows.map((row, idx) => {
                const subline = formatUtmSubline(row);
                const rowKey = `${row.sourceKind}:${row.utmSource ?? ''}:${row.utmMedium ?? ''}:${row.utmCampaign ?? ''}:${idx}`;
                return (
                  <TableRow key={rowKey} data-testid="attribution-funnel-row">
                    <TableCell className="text-sm">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="secondary">{t(`sourceKinds.${row.sourceKind}`)}</Badge>
                        {row.utmCampaign && <span className="font-medium text-foreground">{row.utmCampaign}</span>}
                      </div>
                      {subline && <p className="mt-0.5 text-xs text-subtle-foreground">{subline}</p>}
                    </TableCell>
                    <TableCell className="text-right text-sm tabular-nums">{f.number(row.leads)}</TableCell>
                    <TableCell className="text-right text-sm tabular-nums">{f.number(row.deals)}</TableCell>
                    <TableCell className="text-right text-sm tabular-nums">{f.number(row.wonDeals)}</TableCell>
                    <TableCell className="text-right text-sm tabular-nums">{`${row.conversionPct}%`}</TableCell>
                    <TableCell className="text-right text-sm tabular-nums">
                      {row.revenueByCurrency.length === 0 ? (
                        t('dash')
                      ) : (
                        <div className="space-y-0.5">
                          {row.revenueByCurrency.map((rev) => (
                            <div key={rev.currency}>{f.money(rev.revenue, rev.currency)}</div>
                          ))}
                        </div>
                      )}
                    </TableCell>
                    {showAdsColumns && (
                      <>
                        <TableCell className="text-right text-sm tabular-nums">
                          {row.adSpendByCurrency.length === 0 ? (
                            t('dash')
                          ) : (
                            <div className="space-y-0.5">
                              {row.adSpendByCurrency.map((sp) => (
                                <div key={sp.currency}>{f.money(sp.spend, sp.currency)}</div>
                              ))}
                            </div>
                          )}
                        </TableCell>
                        <TableCell className="text-right text-sm tabular-nums">
                          {row.roasByCurrency.length === 0 ? (
                            t('dash')
                          ) : (
                            <div className="space-y-0.5">
                              {row.roasByCurrency.map((r) => (
                                <div key={r.currency}>
                                  {r.roas ? `${r.roas}x (${r.currency})` : t('dash')}
                                </div>
                              ))}
                            </div>
                          )}
                        </TableCell>
                      </>
                    )}
                  </TableRow>
                );
              })}
            </DataTable>
          </div>
        </>
      )}

      {/* Referral ROI breakdown (#12507, Wave G3) */}
      {report?.referralRoi &&
        (report.referralRoi.activeCodes > 0 ||
          report.referralRoi.rewardedConversions > 0 ||
          report.referralRoi.cappedConversions > 0 ||
          sourceFilter === 'referral') && (
          <Card className="block space-y-3 p-4" data-testid="attribution-referral-roi-card">
            <div className="space-y-0.5">
              <h3 className="text-sm font-semibold text-foreground">{t('referralRoi.title')}</h3>
              <p className="text-xs text-subtle-foreground">{t('referralRoi.subtitle')}</p>
            </div>
            <StatStrip columns={4}>
              <StatCard label={t('referralRoi.activeCodes')} value={f.number(report.referralRoi.activeCodes)} />
              <StatCard
                label={t('referralRoi.rewarded')}
                value={f.number(report.referralRoi.rewardedConversions)}
                hint={t('referralRoi.vouchersHint', {
                  issued: f.number(report.referralRoi.vouchersIssued),
                  redeemed: f.number(report.referralRoi.vouchersRedeemed),
                })}
              />
              <StatCard
                label={t('referralRoi.referredRevenue')}
                value={
                  report.referralRoi.byCurrency.length === 0 ? (
                    t('dash')
                  ) : (
                    <div className="space-y-0.5">
                      {report.referralRoi.byCurrency.map((item) => (
                        <div key={item.currency}>
                          <MoneyText>{f.money(item.referredRevenue, item.currency)}</MoneyText>
                        </div>
                      ))}
                    </div>
                  )
                }
              />
              <StatCard
                label={t('referralRoi.roiMultiple')}
                value={
                  report.referralRoi.byCurrency.length === 0 ? (
                    t('dash')
                  ) : (
                    <div className="space-y-0.5">
                      {report.referralRoi.byCurrency.map((item) => (
                        <div key={item.currency}>
                          {item.roiMultiple ? `${item.roiMultiple}x (${item.currency})` : t('dash')}
                        </div>
                      ))}
                    </div>
                  )
                }
              />
            </StatStrip>
          </Card>
        )}

      {/* Offline QR Campaigns breakdown (#12630, Wave H4) */}
      {report?.offlineQr &&
        (report.offlineQr.activeCodes > 0 ||
          report.offlineQr.totalScans > 0 ||
          report.offlineQr.leads > 0 ||
          report.offlineQr.wonDeals > 0) && (
          <Card className="block space-y-3 p-4" data-testid="attribution-offline-qr-card">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="space-y-0.5">
                <h3 className="text-sm font-semibold text-foreground">{t('offlineQr.title')}</h3>
                <p className="text-xs text-subtle-foreground">{t('offlineQr.subtitle')}</p>
              </div>
              <Link
                to="/$slug/social/qr-studio"
                params={{ slug }}
                className="inline-flex min-h-11 items-center text-sm text-link hover:underline md:min-h-9"
              >
                {t('offlineQr.openStudio')}
              </Link>
            </div>
            <StatStrip columns={4}>
              <StatCard label={t('offlineQr.activeCodes')} value={f.number(report.offlineQr.activeCodes)} />
              <StatCard
                label={t('offlineQr.totalScans')}
                value={f.number(report.offlineQr.totalScans)}
                hint={t('offlineQr.scanToLeadHint', { pct: `${report.offlineQr.scanToLeadPct}%` })}
              />
              <StatCard
                label={t('offlineQr.leads')}
                value={f.number(report.offlineQr.leads)}
                hint={t('offlineQr.wonDealsHint', { count: f.number(report.offlineQr.wonDeals) })}
              />
              <StatCard
                label={t('offlineQr.revenue')}
                value={
                  report.offlineQr.revenueByCurrency.length === 0 ? (
                    t('dash')
                  ) : (
                    <div className="space-y-0.5">
                      {report.offlineQr.revenueByCurrency.map((item) => (
                        <div key={item.currency}>
                          <MoneyText>{f.money(item.revenue, item.currency)}</MoneyText>
                        </div>
                      ))}
                    </div>
                  )
                }
              />
            </StatStrip>
            {report.offlineQr.topCampaigns.length > 0 && (
              <div className="space-y-1.5">
                <p className="text-xs font-medium text-muted-foreground">{t('offlineQr.topCampaignsHeading')}</p>
                <ul className="divide-y divide-border rounded-lg border border-border text-xs">
                  {report.offlineQr.topCampaigns.map((camp) => (
                    <li
                      key={camp.utmCampaign}
                      className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
                    >
                      <div className="min-w-0">
                        <span className="font-medium text-foreground">{camp.name}</span>{' '}
                        <span className="font-mono text-subtle-foreground">({camp.utmCampaign})</span>
                      </div>
                      <div className="flex items-center gap-3 tabular-nums text-muted-foreground">
                        <span>{t('offlineQr.rowScans', { count: f.number(camp.scans) })}</span>
                        <span>{t('offlineQr.rowLeads', { count: f.number(camp.leads) })}</span>
                        <span>{t('offlineQr.rowWon', { count: f.number(camp.wonDeals) })}</span>
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </Card>
        )}

      {/* Marketing coworker Monthly Channel-Mix Brief (read-only analysis card; zero coworker chat buttons) */}
      <Card className="block space-y-3 p-4" data-testid="attribution-uy-brief-card">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-0.5">
            <h3 className="text-sm font-semibold text-foreground">{t('brief.title')}</h3>
            <p className="text-xs text-subtle-foreground">{t('brief.subtitle')}</p>
          </div>
          {canGenerateBrief ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 md:min-h-9"
              loading={briefMutation.isPending}
              disabled={briefMutation.isPending}
              onClick={() =>
                briefMutation.mutate({
                  key: briefKey,
                  days,
                  model,
                  language: locale,
                })
              }
              data-testid="attribution-brief-generate"
            >
              {t('brief.generateButton')}
            </Button>
          ) : (
            <p className="text-xs text-subtle-foreground" data-testid="attribution-brief-viewer-notice">
              {t('brief.viewerNotice')}
            </p>
          )}
        </div>

        {briefError != null && <ErrorText>{errorMessage(briefError)}</ErrorText>}

        {briefResult && (
          <div className="space-y-2" data-testid="attribution-brief-result" data-state={briefResult.aiState}>
            <p className="text-xs text-subtle-foreground" role="status">
              {t(`brief.state.${briefResult.aiState}`)}
            </p>
            <ProposalSurface proposed={!briefResult.deterministicFallback} className="space-y-2">
              <CoworkerAttribution
                coworker="marketing"
                badgeLabel={briefResult.deterministicFallback ? t('brief.deterministicBadge') : t('brief.aiBadge')}
                badgeVariant={briefResult.deterministicFallback ? 'secondary' : 'proposal'}
                tag={briefResult.deterministicFallback ? null : 'ai'}
              />
              <p className="font-medium text-foreground" data-testid="attribution-brief-summary">
                {briefResult.summary}
              </p>
              {briefResult.takeaways.length > 0 && (
                <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground" data-testid="attribution-brief-takeaways">
                  {briefResult.takeaways.map((tip, i) => (
                    <li key={i}>{tip}</li>
                  ))}
                </ul>
              )}
              <p className="text-xs text-subtle-foreground">{t('brief.humanReviewNote')}</p>
            </ProposalSurface>
          </div>
        )}
      </Card>
    </section>
  );
}
