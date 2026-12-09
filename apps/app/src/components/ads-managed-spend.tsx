// SPDX-License-Identifier: AGPL-3.0-only
// Monthly attribution breakdown card on the Engage Ads Spend screen (#7749, ADR-0027):
// distinguishes Ludy-managed spend (campaigns created and launched through Ludy) from external spend
// (campaigns run outside Ludy) for the selected calendar month, per currency. Read-only, zero billing logic.
import { useQuery } from '@tanstack/react-query';
import { useId } from 'react';
import { useTranslations } from 'use-intl';
import type { AdsManagedSpendCurrency } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { useFormat } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import { monthLabel } from '../lib/period-lock.ts';
import { TOUCH_BUTTON } from '../lib/touch.ts';
import { CardSkeleton } from './ui.tsx';

function CurrencyRow({ row, showCurrency }: { row: AdsManagedSpendCurrency; showCurrency: boolean }) {
  const t = useTranslations('ads.managedSpend');
  const f = useFormat();
  const totalCampaigns = row.managedCampaignCount + row.externalCampaignCount;
  return (
    <div className="min-w-0 space-y-2">
      {showCurrency && <h3 className="text-xs font-medium text-subtle-foreground">{row.currency}</h3>}
      <dl className="grid grid-cols-1 gap-x-4 gap-y-3 sm:grid-cols-3">
        <div className="min-w-0">
          <dt className="text-xs text-subtle-foreground">{t('ludyManaged')}</dt>
          <dd className="mt-1 text-lg font-semibold tracking-tight text-foreground tabular-nums [overflow-wrap:anywhere]">
            {f.money(row.ludyManagedSpend, row.currency)}
          </dd>
          <dd className="mt-0.5 text-xs text-subtle-foreground">{t('campaigns', { count: row.managedCampaignCount })}</dd>
        </div>
        <div className="min-w-0">
          <dt className="text-xs text-subtle-foreground">{t('external')}</dt>
          <dd className="mt-1 text-lg font-semibold tracking-tight text-foreground tabular-nums [overflow-wrap:anywhere]">
            {f.money(row.externalSpend, row.currency)}
          </dd>
          <dd className="mt-0.5 text-xs text-subtle-foreground">{t('campaigns', { count: row.externalCampaignCount })}</dd>
        </div>
        <div className="min-w-0">
          <dt className="text-xs text-subtle-foreground">{t('total')}</dt>
          <dd className="mt-1 text-lg font-semibold tracking-tight text-foreground tabular-nums [overflow-wrap:anywhere]">
            {f.money(row.totalSpend, row.currency)}
          </dd>
          <dd className="mt-0.5 text-xs text-subtle-foreground">{t('campaigns', { count: totalCampaigns })}</dd>
        </div>
      </dl>
    </div>
  );
}

export function AdsManagedSpendCard({ month }: { month: string }) {
  const t = useTranslations('ads.managedSpend');
  const headingId = useId();
  const managed = useQuery(orpc.ads.managedSpend.queryOptions({ input: { month } }));

  return (
    <section aria-labelledby={headingId} className="space-y-3" data-testid="ads-managed-spend">
      <h2 id={headingId} className="text-base font-semibold text-foreground">
        {t('title', { month: monthLabel(month) })}
      </h2>
      {managed.isPending ? (
        <CardSkeleton />
      ) : managed.isError ? (
        <div className="flex flex-wrap items-center gap-3" role="status">
          <p className="text-sm text-muted-foreground">{t('error')}</p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={TOUCH_BUTTON}
            loading={managed.isRefetching}
            onClick={() => void managed.refetch()}
          >
            {t('retry')}
          </Button>
        </div>
      ) : (
        <Card className="block space-y-4 p-4">
          {managed.data.currencies.length === 0 ? (
            <p className="text-sm text-muted-foreground" role="status" data-testid="ads-managed-spend-empty">
              {t('empty', { month: monthLabel(month) })}
            </p>
          ) : (
            <div className="divide-y divide-border [&>*:not(:first-child)]:pt-4 [&>*:not(:last-child)]:pb-4">
              {managed.data.currencies.map((row) => (
                <CurrencyRow key={row.currency} row={row} showCurrency={managed.data.currencies.length > 1} />
              ))}
            </div>
          )}
        </Card>
      )}
      <p className="text-xs text-subtle-foreground">{t('selfHostNote')}</p>
    </section>
  );
}
