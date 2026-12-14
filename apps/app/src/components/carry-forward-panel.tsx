// SPDX-License-Identifier: AGPL-3.0-only
// Carry-Forward Open Items section in Month-End Hub Step 1 Checklist (#8734 BRIEF-3; Refs #8572).
// Lists open items carried forward from the prior locked month (`finance.carry_forward.list`),
// provides deep-links to the relevant fix screens, and lets owners/admins Resolve or Dismiss items
// (`finance.carry_forward.resolve`) with >= 44px (`min-h-11`) touch targets.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState, type ReactNode } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type { CarryForwardItemContract, CarryForwardListOut } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { formatMoney } from '../lib/format.ts';
import { CardSkeleton, ErrorText, LoadError, MoneyText } from './ui.tsx';

const LINK_CLASS = 'inline-flex min-h-11 items-center text-xs font-medium text-link hover:underline';

function readStringMeta(meta: Record<string, unknown>, key: string): string | null {
  const val = meta[key];
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null;
}

function CarryForwardFixLink({
  item,
  slug,
  onSelectCrossAudit,
  children,
}: {
  item: CarryForwardItemContract;
  slug: string;
  onSelectCrossAudit?: (() => void) | undefined;
  children: ReactNode;
}) {
  const params = { slug };
  if (item.itemKind === 'missing_invoice') {
    const period = readStringMeta(item.metadata, 'period') ?? item.fromMonth;
    const direction = readStringMeta(item.metadata, 'direction');
    return (
      <Link
        to="/o/$slug/portal-invoices"
        params={params}
        search={{
          period,
          ...(direction === 'sale' ? { direction: 'sale' as const } : {}),
        }}
        className={LINK_CLASS}
        data-testid={`carry-forward-link-${item.id}`}
      >
        {children}
      </Link>
    );
  }
  if (item.itemKind === 'unlinked_bank_line') {
    return (
      <Link
        to="/o/$slug/bank"
        params={params}
        search={{ month: item.fromMonth }}
        className={LINK_CLASS}
        data-testid={`carry-forward-link-${item.id}`}
      >
        {children}
      </Link>
    );
  }
  const pair = readStringMeta(item.metadata, 'pair');
  if (pair === 'invoices_vat') {
    return (
      <Link
        to="/o/$slug/portal-invoices"
        params={params}
        search={{ period: item.fromMonth }}
        className={LINK_CLASS}
        data-testid={`carry-forward-link-${item.id}`}
      >
        {children}
      </Link>
    );
  }
  if (pair === 'vat_ledger') {
    return (
      <Link
        to="/o/$slug/vat"
        params={params}
        search={{ period: item.fromMonth }}
        className={LINK_CLASS}
        data-testid={`carry-forward-link-${item.id}`}
      >
        {children}
      </Link>
    );
  }
  if (pair === 'bank_cash_arap') {
    return (
      <Link
        to="/o/$slug/bank"
        params={params}
        search={{ month: item.fromMonth }}
        className={LINK_CLASS}
        data-testid={`carry-forward-link-${item.id}`}
      >
        {children}
      </Link>
    );
  }
  if (pair === 'stock_ledger') {
    return (
      <Link
        to="/o/$slug/stock"
        params={params}
        className={LINK_CLASS}
        data-testid={`carry-forward-link-${item.id}`}
      >
        {children}
      </Link>
    );
  }
  if (pair === 'cash_threshold_unusual') {
    return (
      <Link
        to="/o/$slug/vouchers"
        params={params}
        className={LINK_CLASS}
        data-testid={`carry-forward-link-${item.id}`}
      >
        {children}
      </Link>
    );
  }
  if (onSelectCrossAudit) {
    return (
      <button
        type="button"
        onClick={onSelectCrossAudit}
        className={LINK_CLASS}
        data-testid={`carry-forward-link-${item.id}`}
      >
        {children}
      </button>
    );
  }
  return (
    <Link
      to="/o/$slug/accounting"
      params={params}
      className={LINK_CLASS}
      data-testid={`carry-forward-link-${item.id}`}
    >
      {children}
    </Link>
  );
}

export function CarryForwardPanelContent({
  data,
  slug,
  canResolve,
  resolvingId,
  resolveError,
  onResolve,
  onSelectCrossAudit,
}: {
  data: CarryForwardListOut;
  slug: string;
  canResolve: boolean;
  resolvingId: string | null;
  resolveError: string | null;
  onResolve: (id: string, status: 'resolved' | 'dismissed') => void;
  onSelectCrossAudit?: (() => void) | undefined;
}) {
  const t = useTranslations('financeMonthEndHub.carryForward');
  const locale = useLocale() === 'en' ? 'en' : 'vi';

  return (
    <Card className="p-4" data-testid="month-end-carry-forward-panel">
      <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold text-foreground">{t('title')}</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge
            variant={data.counts.open > 0 ? 'warning' : 'success'}
            data-testid="carry-forward-open-count"
          >
            {t('openCount', { count: String(data.counts.open) })}
          </Badge>
          {data.counts.resolved > 0 && (
            <Badge variant="secondary">
              {t('resolvedCount', { count: String(data.counts.resolved) })}
            </Badge>
          )}
        </div>
      </div>

      {resolveError && (
        <div className="mb-3">
          <ErrorText>{resolveError}</ErrorText>
        </div>
      )}

      {data.items.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-testid="carry-forward-empty">
          {t('empty')}
        </p>
      ) : (
        <ul className="divide-y divide-border" data-testid="carry-forward-list">
          {data.items.map((item) => {
            const amount =
              readStringMeta(item.metadata, 'amount') ?? readStringMeta(item.metadata, 'total');
            const isOpen = item.status === 'open';
            const isBusy = resolvingId === item.id;

            return (
              <li
                key={item.id}
                className="flex flex-wrap items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0"
                data-testid={`carry-forward-item-${item.id}`}
                data-item-status={item.status}
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant={isOpen ? 'warning' : 'secondary'}>
                      {t(`kinds.${item.itemKind}`)}
                    </Badge>
                    <Badge variant="outline">{t('fromMonth', { month: item.fromMonth })}</Badge>
                    {!isOpen && (
                      <Badge variant={item.status === 'resolved' ? 'success' : 'secondary'}>
                        {t(`statuses.${item.status}`)}
                      </Badge>
                    )}
                  </div>
                  <p className="text-sm text-foreground">
                    <span className="font-medium">{item.summaryCode}</span>
                    {amount && (
                      <>
                        {' · '}
                        <MoneyText className="text-xs font-medium text-foreground">
                          {formatMoney(amount, locale, 'VND')}
                        </MoneyText>
                      </>
                    )}
                  </p>
                  <p className="truncate font-mono text-xs text-muted-foreground">{item.sourceRef}</p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <CarryForwardFixLink
                    item={item}
                    slug={slug}
                    onSelectCrossAudit={onSelectCrossAudit}
                  >
                    {t('openFixScreen')}
                  </CarryForwardFixLink>

                  {canResolve && isOpen && (
                    <>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11"
                        disabled={isBusy}
                        loading={isBusy}
                        onClick={() => onResolve(item.id, 'resolved')}
                        data-testid={`carry-forward-resolve-${item.id}`}
                      >
                        {t('resolveButton')}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="min-h-11"
                        disabled={isBusy}
                        onClick={() => onResolve(item.id, 'dismissed')}
                        data-testid={`carry-forward-dismiss-${item.id}`}
                      >
                        {t('dismissButton')}
                      </Button>
                    </>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

export function CarryForwardPanel({
  month,
  legalEntityId,
  slug,
  ready,
  canResolve,
  onSelectCrossAudit,
}: {
  month: string;
  legalEntityId?: string | undefined;
  slug: string;
  ready: boolean;
  canResolve: boolean;
  onSelectCrossAudit?: (() => void) | undefined;
}) {
  const [resolvingId, setResolvingId] = useState<string | null>(null);

  const listQuery = useQuery({
    ...orpc.financeMonthEnd.carryForwardList.queryOptions({
      input: {
        toMonth: month,
        ...(legalEntityId ? { legalEntityId } : {}),
      },
    }),
    enabled: ready,
  });

  const resolveMutation = useMutation({
    mutationFn: ({ id, status }: { id: string; status: 'resolved' | 'dismissed' }) =>
      client.financeMonthEnd.resolveCarryForward({
        id,
        ...(legalEntityId ? { legalEntityId } : {}),
        status,
      }),
    onMutate: ({ id }) => {
      setResolvingId(id);
    },
    onSettled: () => {
      setResolvingId(null);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: orpc.financeMonthEnd.carryForwardList.key() });
    },
  });

  if (listQuery.isError) {
    return (
      <LoadError
        error={listQuery.error}
        refetch={listQuery.refetch}
        isFetching={listQuery.isFetching}
      />
    );
  }

  if (!listQuery.data) {
    return <CardSkeleton />;
  }

  return (
    <CarryForwardPanelContent
      data={listQuery.data}
      slug={slug}
      canResolve={canResolve}
      resolvingId={resolvingId}
      resolveError={resolveMutation.isError ? errorMessage(resolveMutation.error) : null}
      onResolve={(id, status) => resolveMutation.mutate({ id, status })}
      onSelectCrossAudit={onSelectCrossAudit}
    />
  );
}
