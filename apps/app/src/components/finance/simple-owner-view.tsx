// SPDX-License-Identifier: AGPL-3.0-only
// The Simple Owner View of the finance overview (#13865): five figures in plain words, with no account codes, debits or credits. The balance and what is owed come
// from finance.overview, money in and out from the cash flow statement of the same period; a figure the books cannot give says so and is never shown as 0.
import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import type { FinanceOverview } from '@ludy/kernel-contract';
import { Card } from '@ludy/ui/components/card';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { useFormat } from '../../i18n/provider.tsx';
import { orpc } from '../../lib/api.ts';
import { ownerFlowPeriod, ownerFlows } from '../../lib/finance-owner-view.ts';
import { SAFETY_POLL_MS, pollEvery, useStreamLive } from '../../lib/stream-hook.ts';
import { LoadError } from '../ui.tsx';

type OwnerCard = 'moneyIn' | 'moneyOut' | 'balance' | 'toCollect' | 'toPay';

const LINK_CLASS =
  'mt-auto inline-flex min-h-11 items-center rounded-sm text-xs text-link hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring md:min-h-0 pointer-coarse:min-h-11';

function OwnerFigure({ card, amount, note, children }: { card: OwnerCard; amount: string | null | undefined; note: string; children?: ReactNode }) {
  const t = useTranslations('financeOverview.simple');
  const f = useFormat();
  return (
    <Card className="flex h-full flex-col gap-1.5 p-4" data-testid={`owner-card-${card}`}>
      <h2 className="text-sm font-medium text-muted-foreground">{t(`cards.${card}.label`)}</h2>
      {amount === undefined ? (
        <Skeleton className="h-8 w-32 max-w-full" />
      ) : amount === null ? (
        <p className="text-base font-medium text-muted-foreground">{t('unavailable')}</p>
      ) : (
        <p className="text-2xl font-semibold tabular-nums break-words text-foreground">{f.money(amount)}</p>
      )}
      <p className="text-xs text-subtle-foreground">{note}</p>
      {children}
    </Card>
  );
}

export function SimpleOwnerView({ data, slug, legalEntityId }: { data: FinanceOverview; slug: string; legalEntityId: string | undefined }) {
  const t = useTranslations('financeOverview.simple');
  const f = useFormat();
  const live = useStreamLive();
  const period = ownerFlowPeriod(data);
  const statements = useQuery({
    ...orpc.ledger.statements.queryOptions({ input: { period: period ?? data.to.slice(0, 7), legalEntityId } }),
    enabled: period !== null,
    refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS),
  });
  // undefined while it loads, null when there is no figure to show.
  const flows = period === null ? null : statements.data ? ownerFlows(data, statements.data) : statements.isError ? null : undefined;
  const flowNote = (card: 'moneyIn' | 'moneyOut'): string => {
    if (flows) return t(`cards.${card}.note`, { from: f.date(flows.from), to: f.date(flows.to) });
    if (flows === undefined) return t('loading');
    if (period === null) return t('pickPeriod');
    return statements.isError ? t('loadFailed') : t('noCashFlow');
  };
  const asOf = f.date(data.to);
  return (
    <div data-testid="simple-owner-view">
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <OwnerFigure card="moneyIn" amount={flows && flows.moneyIn} note={flowNote('moneyIn')} />
        <OwnerFigure card="moneyOut" amount={flows && flows.moneyOut} note={flowNote('moneyOut')} />
        <OwnerFigure card="balance" amount={data.cash.amount} note={t('cards.balance.note', { date: asOf })}>
          <Link to="/$slug/bank" params={{ slug }} className={LINK_CLASS}>
            {t('cards.balance.open')}
          </Link>
        </OwnerFigure>
        <OwnerFigure card="toCollect" amount={data.receivables.amount} note={t('cards.toCollect.note', { date: asOf })}>
          <Link to="/$slug/customers" params={{ slug }} className={LINK_CLASS}>
            {t('cards.toCollect.open')}
          </Link>
        </OwnerFigure>
        <OwnerFigure card="toPay" amount={data.payables.amount} note={t('cards.toPay.note', { date: asOf })}>
          <Link to="/$slug/vendors" params={{ slug }} className={LINK_CLASS}>
            {t('cards.toPay.open')}
          </Link>
        </OwnerFigure>
      </div>
      {period !== null && statements.isError && (
        <div className="mt-3">
          <LoadError error={statements.error} refetch={statements.refetch} isFetching={statements.isFetching} />
        </div>
      )}
      {data.mixedCharts === true && (
        <p className="mt-3 text-xs text-warning" data-testid="owner-mixed-note">
          {t('mixed')}
        </p>
      )}
    </div>
  );
}
