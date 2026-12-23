// SPDX-License-Identifier: AGPL-3.0-only
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import { Card } from '@ludy/ui/components/card';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { cn } from '@ludy/ui/lib/utils';
import { orpc } from '../lib/api.ts';
import { useChosenEntity } from './entity-switcher.tsx';

const GLOBAL_HIDDEN_HEALTH_KEYS = new Set([
  'missing_purchase_invoices',
  'tax_risk_blockers',
  'month_close_readiness',
]);

export function BooksHealthCard({ slug, isGlobalPack = false }: { slug: string; isGlobalPack?: boolean | undefined }) {
  const t = useTranslations('booksHealth');
  const entity = useChosenEntity();
  const query = useQuery({ ...orpc.financeBooksHealth.summary.queryOptions({ input: { legalEntityId: entity.legalEntityId } }), enabled: entity.ready });

  if (query.isError) {
    return (
      <Card className="mb-6 p-4 border-destructive/50 bg-destructive/10 text-destructive" role="alert">
        <div className="flex items-center gap-2">
          <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="size-5"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
          <p className="text-sm font-medium">{t('error')}</p>
        </div>
      </Card>
    );
  }

  if (query.isPending || !query.data) {
    return (
      <Card className="mb-6 p-4">
        <div className="space-y-4">
          <Skeleton className="h-6 w-1/3" />
          <Skeleton className="h-2 w-full" />
          <div className="flex gap-2">
            <Skeleton className="h-11 w-24" />
            <Skeleton className="h-11 w-24" />
          </div>
        </div>
      </Card>
    );
  }

  const data = query.data;
  const { score, band, priorityHint, items, receivedPendingReview, overdueCount } = data;
  const visibleItems = isGlobalPack ? items.filter((item) => !GLOBAL_HIDDEN_HEALTH_KEYS.has(item.key)) : items;
  const effectiveScore = isGlobalPack
    ? Math.max(0, Math.min(100, 100 - visibleItems.reduce((sum, item) => sum + item.weightDeducted, 0)))
    : score;
  const effectiveBand = isGlobalPack
    ? effectiveScore < 60
      ? 'critical'
      : effectiveScore < 85
        ? 'attention'
        : 'healthy'
    : band;
  let effectiveTopKey: string | null = priorityHint.kind === 'deterministic' ? priorityHint.topKey : null;
  if (isGlobalPack && priorityHint.kind === 'deterministic') {
    let maxDed = 0;
    effectiveTopKey = null;
    for (const item of visibleItems) {
      if (item.weightDeducted > maxDed) {
        maxDed = item.weightDeducted;
        effectiveTopKey = item.key;
      }
    }
  }

  const bandColor = effectiveBand === 'healthy' ? 'bg-primary' : effectiveBand === 'attention' ? 'bg-warning' : 'bg-destructive';
  const bandText = effectiveBand === 'healthy' ? 'text-primary' : effectiveBand === 'attention' ? 'text-warning' : 'text-destructive';

  return (
    <Card className="mb-6 p-4">
      <div className="flex flex-col gap-4">
        <div className="flex justify-between items-center">
          <div>
            <h2 className="text-lg font-semibold">{t('title')}</h2>
            <p className="text-sm text-muted-foreground">
              {priorityHint.kind === 'deterministic'
                ? t(`priorityHints.${effectiveTopKey || 'healthy'}` as any)
                : priorityHint.text}
            </p>
          </div>
          <div className={cn('text-2xl font-bold', bandText)}>{effectiveScore}/100</div>
        </div>

        <div className="h-2 w-full bg-muted rounded-full overflow-hidden">
          <div
            className={cn('h-full motion-reduce:transition-none', bandColor)}
            style={{ width: `${effectiveScore}%` }}
          />
        </div>

        <div className="flex flex-wrap gap-2">
          {visibleItems.map((item) => {
            let to = '/$slug/inbox';
            let params: any = { slug };
            let search: any = undefined;

            if (item.key === 'unmatched_bank_lines') {
              to = '/$slug/bank';
              search = { month: data.month };
            } else if (item.key === 'missing_purchase_invoices') {
              to = '/$slug/portal-invoices';
              search = { period: data.purchasePeriod ?? data.month };
            } else if (item.key === 'pending_proposals') {
              to = '/$slug/inbox';
              search = { status: 'pending' };
            } else if (item.key === 'tax_risk_blockers') {
              to = '/$slug/accounting/month-end';
              search = { tab: 'cross_audit', month: data.month };
            } else if (item.key === 'month_close_readiness') {
              to = '/$slug/accounting/month-end';
              search = { tab: 'checklist', month: data.month };
            }

            const pillColor =
              item.severity === 'critical'
                ? 'border border-destructive/30 bg-destructive/10 text-destructive hover:bg-destructive/15 dark:border-destructive/40 dark:bg-destructive/15 dark:text-foreground dark:hover:bg-destructive/25'
                : item.severity === 'warning'
                  ? 'border border-warning/30 bg-warning/10 text-warning hover:bg-warning/15 dark:border-warning/40 dark:bg-warning/15 dark:text-foreground dark:hover:bg-warning/20'
                  : 'border border-border bg-muted text-foreground hover:bg-muted/80';

            return (
              <Link 
                key={item.key} 
                to={to as any} 
                params={params}
                search={search}
                className={cn('inline-flex min-h-11 items-center justify-center rounded-md px-4 text-sm font-medium transition-colors', pillColor)}
              >
                {t(`items.${item.key}`)}
                {item.count > 0 && <span className="ml-2 rounded-full border border-current/20 px-2 py-0.5 text-xs tabular-nums">{item.count}</span>}
              </Link>
            );
          })}
          {receivedPendingReview > 0 && (
            <Link
              to="/$slug/bank"
              params={{ slug }}
              search={{ month: data.month, docRequests: 'open' }}
              data-testid="books-health-doc-req-received"
              className="inline-flex min-h-11 items-center justify-center rounded-md border border-warning/30 bg-warning/10 px-4 text-sm font-medium text-warning transition-colors hover:bg-warning/15 dark:border-warning/40 dark:bg-warning/15 dark:text-foreground dark:hover:bg-warning/20"
            >
              {t('receivedPendingReview')}
              <span className="ml-2 rounded-full border border-current/20 px-2 py-0.5 text-xs tabular-nums">
                {receivedPendingReview}
              </span>
            </Link>
          )}
          {overdueCount > 0 && (
            <Link
              to="/$slug/bank"
              params={{ slug }}
              search={{ month: data.month, docRequests: 'open' }}
              data-testid="books-health-doc-req-overdue"
              className="inline-flex min-h-11 items-center justify-center rounded-md border border-destructive/30 bg-destructive/10 px-4 text-sm font-medium text-destructive transition-colors hover:bg-destructive/15 dark:border-destructive/40 dark:bg-destructive/15 dark:text-foreground dark:hover:bg-destructive/25"
            >
              {t('overdueCount')}
              <span className="ml-2 rounded-full border border-current/20 px-2 py-0.5 text-xs tabular-nums">
                {overdueCount}
              </span>
            </Link>
          )}
        </div>
      </div>
    </Card>
  );
}
