// SPDX-License-Identifier: AGPL-3.0-only
import { useId, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useLocale, useTranslations } from 'use-intl';
import {
  isGlobalPack,
  type BooksHealthHintCode,
  type BooksHealthItemKey,
  type FinanceBooksHealthItem,
  type FinanceBooksHealthResult,
} from '@ludy/kernel-contract';
import { Card } from '@ludy/ui/components/card';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { cn } from '@ludy/ui/lib/utils';
import { orpc } from '../lib/api.ts';
import { useChosenEntity } from './entity-switcher.tsx';

const VN_ONLY_HEALTH_KEYS = new Set<BooksHealthItemKey>([
  'missing_purchase_invoices',
  'tax_risk_blockers',
]);

const FOCUS_RING_CLASS =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2';

type DrilldownTarget =
  | { readonly to: '/$slug/bank'; readonly search: { month: string; docRequests?: 'open' } }
  | { readonly to: '/$slug/portal-invoices'; readonly search: { period: string } }
  | { readonly to: '/$slug/inbox'; readonly search: { status: 'pending' } }
  | { readonly to: '/$slug/accounting/month-end'; readonly search: { tab: 'cross_audit' | 'checklist'; month: string } }
  | { readonly to: '/$slug/vouchers'; readonly search?: { from: string; to: string } | undefined };

function monthDateRange(month: string): { from: string; to: string } | undefined {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month);
  if (!match) return undefined;
  const year = Number(match[1]);
  const m = Number(match[2]);
  const lastDay = new Date(Date.UTC(year, m, 0)).getUTCDate();
  return {
    from: `${month}-01`,
    to: `${month}-${String(lastDay).padStart(2, '0')}`,
  };
}

function drilldownTargetFor(
  key: BooksHealthItemKey,
  data: Pick<FinanceBooksHealthResult, 'month' | 'purchasePeriod'>,
): DrilldownTarget {
  switch (key) {
    case 'unmatched_bank_lines':
      return { to: '/$slug/bank', search: { month: data.month } };
    case 'missing_purchase_invoices':
      return { to: '/$slug/portal-invoices', search: { period: data.purchasePeriod ?? data.month } };
    case 'pending_proposals':
      return { to: '/$slug/inbox', search: { status: 'pending' } };
    case 'tax_risk_blockers':
      return { to: '/$slug/accounting/month-end', search: { tab: 'cross_audit', month: data.month } };
    case 'month_close_readiness':
      return { to: '/$slug/accounting/month-end', search: { tab: 'checklist', month: data.month } };
    case 'bank_balance_breaks':
      return { to: '/$slug/bank', search: { month: data.month } };
    case 'negative_cash_days':
      return { to: '/$slug/vouchers', search: monthDateRange(data.month) };
    case 'overdue_doc_requests':
      return { to: '/$slug/bank', search: { month: data.month, docRequests: 'open' } };
  }
}

function HealthDrilldownLink({
  target,
  slug,
  className,
  ariaLabel,
  testId,
  children,
}: {
  target: DrilldownTarget;
  slug: string;
  className: string;
  ariaLabel?: string | undefined;
  testId: string;
  children: ReactNode;
}) {
  const params = { slug };
  switch (target.to) {
    case '/$slug/bank':
      return (
        <Link
          to="/$slug/bank"
          params={params}
          search={{
            month: target.search.month,
            ...(target.search.docRequests ? { docRequests: target.search.docRequests } : {}),
          }}
          aria-label={ariaLabel}
          data-testid={testId}
          className={className}
        >
          {children}
        </Link>
      );
    case '/$slug/portal-invoices':
      return (
        <Link
          to="/$slug/portal-invoices"
          params={params}
          search={target.search}
          aria-label={ariaLabel}
          data-testid={testId}
          className={className}
        >
          {children}
        </Link>
      );
    case '/$slug/inbox':
      return (
        <Link
          to="/$slug/inbox"
          params={params}
          search={target.search}
          aria-label={ariaLabel}
          data-testid={testId}
          className={className}
        >
          {children}
        </Link>
      );
    case '/$slug/accounting/month-end':
      return (
        <Link
          to="/$slug/accounting/month-end"
          params={params}
          search={target.search as any}
          aria-label={ariaLabel}
          data-testid={testId}
          className={className}
        >
          {children}
        </Link>
      );
    case '/$slug/vouchers':
      return (
        <Link
          to="/$slug/vouchers"
          params={params}
          {...(target.search ? { search: target.search } : {})}
          aria-label={ariaLabel}
          data-testid={testId}
          className={className}
        >
          {children}
        </Link>
      );
  }
}

function itemRecoverablePoints(item: FinanceBooksHealthItem): number {
  return item.recoverablePoints ?? item.weightDeducted;
}

function pillColorFor(severity: FinanceBooksHealthItem['severity']): string {
  if (severity === 'critical') {
    return 'border border-destructive/30 bg-destructive/10 text-destructive hover:bg-destructive/15 dark:border-destructive/40 dark:bg-destructive/15 dark:text-foreground dark:hover:bg-destructive/25';
  }
  if (severity === 'warning') {
    return 'border border-warning/30 bg-warning/10 text-warning hover:bg-warning/15 dark:border-warning/40 dark:bg-warning/15 dark:text-foreground dark:hover:bg-warning/20';
  }
  return 'border border-border bg-muted text-foreground hover:bg-muted/80';
}

function isKnownHintCode(value: string | null | undefined): value is BooksHealthHintCode {
  return (
    value === 'healthy' ||
    value === 'no_data' ||
    value === 'unmatched_bank_lines' ||
    value === 'missing_purchase_invoices' ||
    value === 'pending_proposals' ||
    value === 'tax_risk_blockers' ||
    value === 'month_close_readiness' ||
    value === 'bank_balance_breaks' ||
    value === 'negative_cash_days' ||
    value === 'overdue_doc_requests'
  );
}

export function BooksHealthCard({
  slug,
  isGlobalPack: isGlobalPackProp = false,
}: {
  slug: string;
  isGlobalPack?: boolean | undefined;
}) {
  const t = useTranslations('booksHealth');
  const locale: 'en' | 'vi' = useLocale() === 'en' ? 'en' : 'vi';
  const entity = useChosenEntity();
  const headingId = useId();
  const checklistId = useId();

  const [blockersExpanded, setBlockersExpanded] = useState(false);
  const [seenScope, setSeenScope] = useState(() => ({ slug, legalEntityId: entity.legalEntityId }));
  if (seenScope.slug !== slug || seenScope.legalEntityId !== entity.legalEntityId) {
    setSeenScope({ slug, legalEntityId: entity.legalEntityId });
    setBlockersExpanded(false);
  }

  // Fail-closed org slug guard: never fire queries, display stale org data, or run actions until org.get matches slug.
  const org = useQuery(orpc.org.get.queryOptions());
  const orgMatchesSlug = org.data?.slug === slug;

  const query = useQuery({
    ...orpc.financeBooksHealth.summary.queryOptions({
      input: {
        ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
        locale,
      },
    }),
    enabled: entity.ready && orgMatchesSlug,
  });

  if ((org.isError && !org.data) || (orgMatchesSlug && query.isError)) {
    return (
      <Card className="mb-6 border-destructive/50 bg-destructive/10 p-4 text-destructive" role="alert">
        <div className="flex items-center gap-2">
          <svg
            aria-hidden="true"
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="size-5 shrink-0"
          >
            <circle cx="12" cy="12" r="10" />
            <line x1="12" y1="8" x2="12" y2="12" />
            <line x1="12" y1="16" x2="12.01" y2="16" />
          </svg>
          <p className="text-sm font-medium">{t('error')}</p>
        </div>
      </Card>
    );
  }

  const data = orgMatchesSlug ? query.data : undefined;

  if (!orgMatchesSlug || query.isPending || !data) {
    return (
      <Card className="mb-6 p-4" aria-busy="true" data-testid="books-health-skeleton">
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

  const effectiveIsGlobal =
    isGlobalPackProp || isGlobalPack(org.data) || data.localizationPack === 'global';

  const { score, band, priorityHint, items, receivedPendingReview, overdueCount } = data;
  const isNoData = data.hasData === false || band === 'no_data';
  const clampedScore = isNoData ? 0 : Math.max(0, Math.min(100, score));
  const visibleItems = effectiveIsGlobal
    ? items.filter((item) => !VN_ONLY_HEALTH_KEYS.has(item.key))
    : items;

  const activeBlockers = isNoData
    ? []
    : [...visibleItems]
        .filter((item) => item.count > 0)
        .sort((a, b) => {
          const ptsDiff = itemRecoverablePoints(b) - itemRecoverablePoints(a);
          if (ptsDiff !== 0) return ptsDiff;
          return b.count - a.count;
        });

  const totalRecoverablePoints = activeBlockers.reduce(
    (sum, item) => sum + itemRecoverablePoints(item),
    0,
  );

  const hasPositiveOverdueItem = visibleItems.some(
    (item) => item.key === 'overdue_doc_requests' && item.count > 0,
  );

  let resolvedHintCode: BooksHealthHintCode = isNoData ? 'no_data' : 'healthy';
  if (!isNoData && priorityHint.kind === 'deterministic') {
    const candidate = priorityHint.hintCode ?? priorityHint.topKey;
    if (
      isKnownHintCode(candidate) &&
      (!effectiveIsGlobal ||
        candidate === 'healthy' ||
        candidate === 'no_data' ||
        !VN_ONLY_HEALTH_KEYS.has(candidate))
    ) {
      resolvedHintCode = candidate;
    } else if (activeBlockers[0]) {
      resolvedHintCode = activeBlockers[0].key;
    }
  }

  const bandColor = isNoData
    ? 'bg-muted-foreground/30'
    : band === 'healthy'
      ? 'bg-primary'
      : band === 'attention'
        ? 'bg-warning'
        : 'bg-destructive';
  const bandText = isNoData
    ? 'text-muted-foreground'
    : band === 'healthy'
      ? 'text-primary'
      : band === 'attention'
        ? 'text-warning'
        : 'text-destructive';
  const bandBadgeColor = isNoData
    ? 'border-border bg-muted text-muted-foreground'
    : band === 'healthy'
      ? 'border-primary/30 bg-primary/10 text-primary dark:border-primary/40 dark:bg-primary/15 dark:text-foreground'
      : band === 'attention'
        ? 'border-warning/30 bg-warning/10 text-warning dark:border-warning/40 dark:bg-warning/15 dark:text-foreground'
        : 'border-destructive/30 bg-destructive/10 text-destructive dark:border-destructive/40 dark:bg-destructive/15 dark:text-foreground';

  const handleToggleBlockers = () => {
    if (!orgMatchesSlug) return;
    setBlockersExpanded((prev) => !prev);
  };

  return (
    <Card className="mb-6 p-4" data-testid="books-health-card">
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h2 id={headingId} className="text-lg font-semibold text-foreground">
              {t('title')}
            </h2>
            <p className="text-sm text-muted-foreground" data-testid="books-health-priority-hint">
              {isNoData || priorityHint.kind === 'deterministic'
                ? t(`priorityHints.${resolvedHintCode}`)
                : priorityHint.text}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <span
              className={cn(
                'inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium',
                bandBadgeColor,
              )}
              data-testid="books-health-band"
            >
              {t(`bands.${band}`)}
            </span>
            <div className={cn('text-2xl font-bold tabular-nums', bandText)} data-testid="books-health-score">
              {t('scoreLabel', { score: isNoData ? '--' : String(clampedScore) })}
            </div>
          </div>
        </div>

        <div
          role="progressbar"
          aria-valuenow={clampedScore}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuetext={isNoData ? t('bands.no_data') : undefined}
          aria-labelledby={headingId}
          className="h-2 w-full overflow-hidden rounded-full bg-muted"
          data-testid="books-health-progress"
        >
          <div
            className={cn('h-full transition-all motion-reduce:transition-none', bandColor)}
            style={{ width: `${clampedScore}%` }}
          />
        </div>

        <p
          role="status"
          aria-live="polite"
          className="text-xs text-muted-foreground"
          data-testid="books-health-live-status"
        >
          {isNoData
            ? t('liveStatusNoData')
            : activeBlockers.length === 0
              ? t('liveStatusHealthy', { score: String(clampedScore) })
              : t('liveStatusBlockers', {
                  score: String(clampedScore),
                  blockers: String(activeBlockers.length),
                  recoverable: String(totalRecoverablePoints),
                })}
        </p>

        {isNoData ? (
          <div
            className="space-y-3 rounded-lg border border-border bg-muted/30 p-3.5"
            data-testid="books-health-empty-state"
          >
            <p className="text-sm text-muted-foreground">{t('emptyBody')}</p>
            <div className="flex flex-wrap gap-2">
              <Link
                to="/$slug/inbox"
                params={{ slug }}
                data-testid="books-health-cta-inbox"
                className={cn(
                  'inline-flex min-h-11 items-center justify-center rounded-md border border-border bg-background px-4 text-sm font-medium text-foreground transition-colors hover:bg-muted',
                  FOCUS_RING_CLASS,
                )}
              >
                {t('onboarding.inbox')}
              </Link>
              <Link
                to="/$slug/bank"
                params={{ slug }}
                search={{ month: data.month }}
                data-testid="books-health-cta-bank"
                className={cn(
                  'inline-flex min-h-11 items-center justify-center rounded-md border border-border bg-background px-4 text-sm font-medium text-foreground transition-colors hover:bg-muted',
                  FOCUS_RING_CLASS,
                )}
              >
                {t('onboarding.bank')}
              </Link>
              {!effectiveIsGlobal && (
                <Link
                  to="/$slug/portal-invoices"
                  params={{ slug }}
                  search={{ period: data.purchasePeriod ?? data.month }}
                  data-testid="books-health-cta-portal-invoices"
                  className={cn(
                    'inline-flex min-h-11 items-center justify-center rounded-md border border-border bg-background px-4 text-sm font-medium text-foreground transition-colors hover:bg-muted',
                    FOCUS_RING_CLASS,
                  )}
                >
                  {t('onboarding.portalInvoices')}
                </Link>
              )}
            </div>
          </div>
        ) : (
        <>
        <div className="flex flex-wrap gap-2">
          {visibleItems.map((item) => {
            const target = drilldownTargetFor(item.key, data);
            const recoverable = itemRecoverablePoints(item);
            const pillColor = pillColorFor(item.severity);
            const isOverduePill = item.key === 'overdue_doc_requests' && item.count > 0;

            return (
              <HealthDrilldownLink
                key={item.key}
                target={target}
                slug={slug}
                testId={isOverduePill ? 'books-health-doc-req-overdue' : `books-health-pill-${item.key}`}
                className={cn(
                  'inline-flex min-h-11 items-center justify-center gap-1.5 rounded-md px-4 text-sm font-medium transition-colors',
                  FOCUS_RING_CLASS,
                  pillColor,
                )}
              >
                <span>{t(`items.${item.key}`)}</span>
                {item.count > 0 && (
                  <span className="rounded-full border border-current/20 px-2 py-0.5 text-xs tabular-nums">
                    {item.count}
                  </span>
                )}
                {item.count > 0 && recoverable > 0 && (
                  <span className="text-xs font-semibold tabular-nums">
                    {t('recoverablePointsBadge', { points: String(recoverable) })}
                  </span>
                )}
              </HealthDrilldownLink>
            );
          })}
          {receivedPendingReview > 0 && (
            <Link
              to="/$slug/bank"
              params={{ slug }}
              search={{ month: data.month, docRequests: 'open' }}
              data-testid="books-health-doc-req-received"
              className={cn(
                'inline-flex min-h-11 items-center justify-center gap-1.5 rounded-md border border-warning/30 bg-warning/10 px-4 text-sm font-medium text-warning transition-colors hover:bg-warning/15 dark:border-warning/40 dark:bg-warning/15 dark:text-foreground dark:hover:bg-warning/20',
                FOCUS_RING_CLASS,
              )}
            >
              <span>{t('receivedPendingReview')}</span>
              <span className="rounded-full border border-current/20 px-2 py-0.5 text-xs tabular-nums">
                {receivedPendingReview}
              </span>
            </Link>
          )}
          {!hasPositiveOverdueItem && overdueCount > 0 && (
            <Link
              to="/$slug/bank"
              params={{ slug }}
              search={{ month: data.month, docRequests: 'open' }}
              data-testid="books-health-doc-req-overdue"
              className={cn(
                'inline-flex min-h-11 items-center justify-center gap-1.5 rounded-md border border-destructive/30 bg-destructive/10 px-4 text-sm font-medium text-destructive transition-colors hover:bg-destructive/15 dark:border-destructive/40 dark:bg-destructive/15 dark:text-foreground dark:hover:bg-destructive/25',
                FOCUS_RING_CLASS,
              )}
            >
              <span>{t('overdueCount')}</span>
              <span className="rounded-full border border-current/20 px-2 py-0.5 text-xs tabular-nums">
                {overdueCount}
              </span>
            </Link>
          )}
        </div>

        {activeBlockers.length > 0 ? (
          <div className="border-t border-border pt-3">
            <button
              type="button"
              onClick={handleToggleBlockers}
              aria-expanded={blockersExpanded}
              aria-controls={checklistId}
              data-testid="books-health-toggle-blockers"
              className={cn(
                'inline-flex min-h-11 items-center justify-between gap-2 rounded-md border border-border bg-background px-4 text-sm font-medium text-foreground transition-colors hover:bg-muted/70',
                FOCUS_RING_CLASS,
              )}
            >
              <span>
                {blockersExpanded
                  ? t('toggleBlockersHide', { count: String(activeBlockers.length) })
                  : t('toggleBlockersShow', {
                      count: String(activeBlockers.length),
                      points: String(totalRecoverablePoints),
                    })}
              </span>
              <svg
                aria-hidden="true"
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                className={cn('size-4 shrink-0 transition-transform motion-reduce:transition-none', blockersExpanded && 'rotate-180')}
              >
                <polyline points="6 9 12 15 18 9" />
              </svg>
            </button>

            {blockersExpanded && (
              <ul
                id={checklistId}
                aria-label={t('blockerChecklistLabel')}
                data-testid="books-health-blocker-list"
                className="mt-3 divide-y divide-border rounded-md border border-border bg-muted/30"
              >
                {activeBlockers.map((item) => {
                  const target = drilldownTargetFor(item.key, data);
                  const recoverable = itemRecoverablePoints(item);
                  const itemLabel = t(`items.${item.key}`);
                  const actionText = t('fixAction');
                  const actionAriaLabel =
                    recoverable > 0
                      ? t('fixActionAria', {
                          action: actionText,
                          item: itemLabel,
                          points: String(recoverable),
                        })
                      : t('fixActionAriaNoPoints', { action: actionText, item: itemLabel });

                  return (
                    <li
                      key={item.key}
                      data-testid={`books-health-blocker-row-${item.key}`}
                      className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-medium text-foreground">{itemLabel}</span>
                          <span className="rounded-full border border-border bg-background px-2 py-0.5 text-xs text-muted-foreground tabular-nums">
                            {t('blockerCountLabel', { count: String(item.count) })}
                          </span>
                          {recoverable > 0 && (
                            <span
                              data-testid={`books-health-recoverable-${item.key}`}
                              className={cn(
                                'rounded-full border px-2 py-0.5 text-xs font-semibold tabular-nums',
                                item.severity === 'critical'
                                  ? 'border-destructive/30 bg-destructive/10 text-destructive dark:border-destructive/40 dark:bg-destructive/15 dark:text-foreground'
                                  : 'border-warning/30 bg-warning/10 text-warning dark:border-warning/40 dark:bg-warning/15 dark:text-foreground',
                              )}
                            >
                              {t('recoverablePointsBadge', { points: String(recoverable) })}
                            </span>
                          )}
                        </div>
                        <p className="mt-0.5 text-xs text-muted-foreground">
                          {t(`priorityHints.${item.key}`)}
                        </p>
                      </div>
                      <HealthDrilldownLink
                        target={target}
                        slug={slug}
                        ariaLabel={actionAriaLabel}
                        testId={`books-health-fix-${item.key}`}
                        className={cn(
                          'inline-flex min-h-11 shrink-0 items-center justify-center rounded-md border border-border bg-background px-4 text-sm font-medium text-foreground transition-colors hover:bg-muted',
                          FOCUS_RING_CLASS,
                        )}
                      >
                        {actionText}
                      </HealthDrilldownLink>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        ) : (
          <p className="border-t border-border pt-3 text-sm text-muted-foreground" data-testid="books-health-all-clear">
            {t('allClear', { month: data.month })}
          </p>
        )}
        </>
        )}
      </div>
    </Card>
  );
}
