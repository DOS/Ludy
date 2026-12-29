// SPDX-License-Identifier: AGPL-3.0-only
// CRM "Tuần rồi" block (#8181; plan docs/plan/vy.md section 5 C5): deterministic weekly sales figures
// (Monday to Sunday, Vietnam calendar Asia/Ho_Chi_Minh) with a fixed template sentence. Works completely
// with AI off; never calls a model and formats every monetary amount from decimal strings per currency.
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import type { SalesWeekContactSource, SalesWeekSummary } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { MoneyText } from './ui.tsx';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import { formatDate, formatMoney } from '../lib/format.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

function formatCurrencyTotals(
  totals: Readonly<Record<string, string>>,
  locale: 'vi' | 'en',
  baseCurrency = 'VND',
): string {
  const entries = Object.entries(totals);
  if (entries.length === 0) return formatMoney('0', locale, baseCurrency);
  return entries.map(([currency, amount]) => formatMoney(amount, locale, currency)).join(' · ');
}

function hasAnyWeeklyActivity(summary: SalesWeekSummary): boolean {
  return (
    summary.newContacts.total > 0 ||
    summary.newDeals > 0 ||
    summary.quotes.sent > 0 ||
    summary.quotes.accepted > 0 ||
    summary.quotes.declined > 0 ||
    summary.quotes.expired > 0 ||
    summary.orders.count > 0 ||
    summary.deliveries.delivered > 0 ||
    summary.deliveries.failed > 0 ||
    summary.support.inquiries > 0 ||
    summary.support.partial ||
    summary.openDealsByStage.some((s) => s.count > 0) ||
    summary.staleDeals.length > 0
  );
}

export function SalesWeekCard({ onOpenDeal }: { onOpenDeal?: (dealId: string) => void }) {
  const t = useTranslations('deals.salesWeek');
  const f = useFormat();
  const { locale } = useLocaleSetting();
  const [expanded, setExpanded] = useState(true);
  const query = useQuery({
    ...orpc.crm.salesWeek.summary.queryOptions({ input: {} }),
    refetchOnWindowFocus: false,
    retry: false,
  });

  if (query.isError) return null;
  if (query.isPending) {
    return (
      <section aria-label={t('title')} className="mb-4">
        <div aria-busy="true" className="h-24 animate-pulse rounded-xl border bg-muted/40 motion-reduce:animate-none">
          <span className="sr-only">{t('loading')}</span>
        </div>
      </section>
    );
  }

  const summary = query.data;
  const baseCurrency = summary.baseCurrency ?? 'VND';
  const fromLabel = formatDate(summary.weekStart, locale);
  const toLabel = formatDate(summary.weekEnd, locale);
  const orderValueText = formatCurrencyTotals(summary.orders.valueByCurrency, locale, baseCurrency);
  const stageNameById = new Map(summary.openDealsByStage.map((s) => [s.stageId, s.stageName]));
  const active = hasAnyWeeklyActivity(summary);
  // A reply time in hours past the first one: '95 phút' reads worse than '1 giờ 35 phút'.
  const replyDuration = (total: number): string => {
    const hours = Math.floor(total / 60);
    const minutes = total % 60;
    if (hours === 0) return t('tiles.supportMinutes', { minutes });
    return minutes === 0 ? t('tiles.supportHours', { hours }) : t('tiles.supportHoursMinutes', { hours, minutes });
  };
  const sourceLabel = (source: SalesWeekContactSource) => t(`sources.${source}`);

  return (
    <section aria-labelledby="crm-sales-week-heading" className="mb-4" data-testid="crm-sales-week-card">
      <Card className="p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-baseline gap-2">
            <h2 id="crm-sales-week-heading" className="text-sm font-semibold text-foreground">
              {t('title')}
            </h2>
            <span className="text-xs tabular-nums text-subtle-foreground" data-testid="sales-week-range">
              {t('range', { from: fromLabel, to: toLabel })}
            </span>
          </div>
          {active && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className={PHONE_TARGET}
              aria-expanded={expanded}
              onClick={() => setExpanded((prev) => !prev)}
              data-testid="sales-week-toggle"
            >
              {expanded ? t('collapse') : t('expand')}
            </Button>
          )}
        </div>

        <p className="mt-2 text-sm text-foreground" data-testid="sales-week-template">
          {active
            ? t('templateSentence', {
                contacts: f.number(summary.newContacts.total),
                deals: f.number(summary.newDeals),
                quotesSent: f.number(summary.quotes.sent),
                quotesAccepted: f.number(summary.quotes.accepted),
                orders: f.number(summary.orders.count),
                orderValue: orderValueText,
                delivered: f.number(summary.deliveries.delivered),
              })
            : t('empty', { from: fromLabel, to: toLabel })}
        </p>

        {active && expanded && (
          <div className="mt-3 space-y-3">
            <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5 text-sm sm:grid-cols-3 lg:grid-cols-5">
              <div data-testid="sales-week-contacts">
                <dt className="text-xs text-subtle-foreground">{t('tiles.newContacts')}</dt>
                <dd className="font-mono tabular-nums text-foreground">{f.number(summary.newContacts.total)}</dd>
                {summary.newContacts.bySource.length > 0 && (
                  <dd className="mt-0.5 text-xs text-subtle-foreground">
                    {summary.newContacts.bySource
                      .map((entry) => `${sourceLabel(entry.source)}: ${f.number(entry.count)}`)
                      .join(', ')}
                  </dd>
                )}
              </div>

              <div data-testid="sales-week-deals">
                <dt className="text-xs text-subtle-foreground">{t('tiles.newDeals')}</dt>
                <dd className="font-mono tabular-nums text-foreground">{f.number(summary.newDeals)}</dd>
              </div>

              <div data-testid="sales-week-quotes">
                <dt className="text-xs text-subtle-foreground">{t('tiles.quotes')}</dt>
                <dd className="font-mono tabular-nums text-foreground">
                  {t('tiles.quotesDetail', {
                    sent: f.number(summary.quotes.sent),
                    accepted: f.number(summary.quotes.accepted),
                  })}
                </dd>
                <dd className="mt-0.5 text-xs tabular-nums text-subtle-foreground">
                  {t('tiles.quotesOther', {
                    declined: f.number(summary.quotes.declined),
                    expired: f.number(summary.quotes.expired),
                  })}
                </dd>
              </div>

              <div data-testid="sales-week-orders">
                <dt className="text-xs text-subtle-foreground">{t('tiles.orders')}</dt>
                <dd className="font-mono tabular-nums text-foreground">{f.number(summary.orders.count)}</dd>
                <dd className="mt-0.5 text-xs text-subtle-foreground">
                  <MoneyText>{orderValueText}</MoneyText>
                </dd>
              </div>

              <div data-testid="sales-week-deliveries">
                <dt className="text-xs text-subtle-foreground">{t('tiles.deliveries')}</dt>
                <dd className="font-mono tabular-nums text-foreground">
                  {t('tiles.deliveriesDetail', {
                    delivered: f.number(summary.deliveries.delivered),
                    failed: f.number(summary.deliveries.failed),
                  })}
                </dd>
              </div>

              {(summary.support.inquiries > 0 || summary.support.partial) && (
                <div className="col-span-2 sm:col-span-3 lg:col-span-5" data-testid="sales-week-support">
                  <dt className="text-xs text-subtle-foreground">{t('tiles.support')}</dt>
                  <dd className="font-mono tabular-nums text-foreground">
                    {t('tiles.supportDetail', {
                      inquiries: summary.support.inquiries,
                      answered: summary.support.answered,
                    })}
                  </dd>
                  {(summary.support.medianReplyMinutes !== null || summary.support.waiting > 0 || summary.support.partial) && (
                    <dd className="mt-0.5 text-xs tabular-nums text-subtle-foreground">
                      {[
                        summary.support.medianReplyMinutes !== null
                          ? t('tiles.supportMedian', { duration: replyDuration(summary.support.medianReplyMinutes) })
                          : null,
                        summary.support.waiting > 0 ? t('tiles.supportWaiting', { count: summary.support.waiting }) : null,
                        summary.support.partial ? t('tiles.supportPartial') : null,
                      ]
                        .filter((part) => part !== null)
                        .join(' · ')}
                    </dd>
                  )}
                </div>
              )}
            </dl>

            {summary.openDealsByStage.length > 0 && (
              <div className="border-t border-border pt-2.5" data-testid="sales-week-open-stages">
                <p className="text-xs font-medium text-subtle-foreground">{t('openByStage')}</p>
                <div className="mt-1.5 flex flex-wrap gap-2">
                  {summary.openDealsByStage.map((stage) => (
                    <Badge key={stage.stageId} variant="outline" className="gap-1.5 font-normal">
                      <span>{stage.stageName}</span>
                      <span className="font-mono tabular-nums">{f.number(stage.count)}</span>
                      {Object.keys(stage.valueByCurrency).length > 0 && (
                        <span className="font-mono tabular-nums text-subtle-foreground">
                          ({formatCurrencyTotals(stage.valueByCurrency, locale, baseCurrency)})
                        </span>
                      )}
                    </Badge>
                  ))}
                </div>
              </div>
            )}

            {summary.staleDeals.length > 0 && (
              <div className="border-t border-border pt-2.5" data-testid="sales-week-stale-deals">
                <p className="text-xs font-medium text-subtle-foreground">
                  {t('staleHeading', { count: summary.staleDeals.length })}
                </p>
                <ul className="mt-1.5 flex flex-wrap gap-2">
                  {summary.staleDeals.map((deal, index) => (
                    <li key={deal.dealId}>
                      {onOpenDeal ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className={`gap-1.5 ${PHONE_TARGET}`}
                          onClick={() => onOpenDeal(deal.dealId)}
                          data-testid={`sales-week-stale-${index}`}
                        >
                          <span>{stageNameById.get(deal.stageId) ?? t('staleDealFallback')}</span>
                          <MoneyText>{formatMoney(deal.amount, locale, deal.currency)}</MoneyText>
                          <span className="text-xs text-subtle-foreground">
                            · {t(`staleReason.${deal.reason}`)} ({formatDate(deal.sinceOn, locale)})
                          </span>
                        </Button>
                      ) : (
                        <span
                          className="inline-flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1 text-xs text-foreground"
                          data-testid={`sales-week-stale-${index}`}
                        >
                          <span>{stageNameById.get(deal.stageId) ?? t('staleDealFallback')}</span>
                          <MoneyText>{formatMoney(deal.amount, locale, deal.currency)}</MoneyText>
                          <span className="text-subtle-foreground">
                            · {t(`staleReason.${deal.reason}`)} ({formatDate(deal.sinceOn, locale)})
                          </span>
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}

        <p className="mt-3 text-xs text-subtle-foreground" data-testid="sales-week-footer">
          {t('deterministicNote')}
        </p>
      </Card>
    </section>
  );
}
