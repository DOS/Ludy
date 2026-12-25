// SPDX-License-Identifier: AGPL-3.0-only
// Wave 51D (Slice 177, #12917): Envelope Counterparty History Drawer matched by signer email
// or normalized 10/13-digit Vietnam MST. 100% deterministic / AI-off, respects loaded org list
// authorization, displays per-currency Decimal totals, and provides 1-click navigation.
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type { SignEnvelopeStatus } from '../../lib/sign-fields.ts';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card, CardContent } from '@ludy/ui/components/card';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@ludy/ui/components/sheet';
import { cn } from '@ludy/ui/lib/utils';
import {
  buildCounterpartyHistory,
  extractCounterpartyIdentities,
  filterCounterpartyHistoryItems,
  formatCounterpartyCurrencyTotals,
  formatCounterpartyDateDisplay,
  mergeAuthorizedCounterpartyCandidates,
  type CounterpartyHistoryCurrentEnvelope,
  type CounterpartyHistoryEnvelopeCandidate,
  type CounterpartyHistoryItem,
  type CounterpartyHistoryLocale,
  type CounterpartyHistoryStatusFilter,
} from '../../features/sign/counterparty-history.ts';
import { errorMessage } from '../../lib/api.ts';
import { signApi } from '../../lib/sign-api.ts';
import { formatOverdueMoney } from '../../lib/sign-overdue-followup.ts';

export interface CounterpartyHistoryDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly triggerRef?: RefObject<HTMLButtonElement | null> | undefined;
  readonly slug: string;
  readonly currentEnvelope: CounterpartyHistoryCurrentEnvelope;
  /** Internal org member emails (all org members + signed-in user) excluded from counterparty identity. */
  readonly orgMemberEmails?: readonly string[] | null | undefined;
  /** Org's own tax code (MST) excluded from counterparty MST matching. */
  readonly orgTaxCode?: string | null | undefined;
  /** Hold matching while org member/taxCode metadata is still loading. */
  readonly orgScopePending?: boolean | undefined;
  /** True when org.get failed so we refuse to match without org member/taxCode exclusion. */
  readonly orgScopeError?: boolean | undefined;
  readonly onRetryOrgScope?: (() => void) | undefined;
  /** Optional test hook to supply already-authorized candidates without network queries. */
  readonly candidatesOverride?: readonly CounterpartyHistoryEnvelopeCandidate[] | null | undefined;
  /** Optional test hook to supply explicit authorized envelope IDs for confidential-doc checks. */
  readonly authorizedEnvelopeIdsOverride?: ReadonlySet<string> | readonly string[] | null | undefined;
  readonly loadingOverride?: boolean | undefined;
  readonly errorOverride?: string | null | undefined;
}

const STATUS_FILTERS: readonly CounterpartyHistoryStatusFilter[] = [
  'all',
  'completed',
  'pending',
  'declined',
];

function statusBadgeVariant(
  status: SignEnvelopeStatus,
): 'success' | 'warning' | 'destructive' | 'secondary' | 'outline' {
  if (status === 'completed') return 'success';
  if (status === 'sent' || status === 'in_progress') return 'warning';
  if (status === 'declined' || status === 'voided') return 'destructive';
  if (status === 'draft') return 'secondary';
  return 'outline';
}

export function CounterpartyHistoryDrawer({
  open,
  onOpenChange,
  triggerRef,
  slug,
  currentEnvelope,
  orgMemberEmails,
  orgTaxCode,
  orgScopePending = false,
  orgScopeError = false,
  onRetryOrgScope,
  candidatesOverride,
  authorizedEnvelopeIdsOverride,
  loadingOverride,
  errorOverride,
}: CounterpartyHistoryDrawerProps) {
  const t = useTranslations('sign.counterpartyHistory');
  const statusT = useTranslations('sign.statuses');
  const common = useTranslations('common');
  const rawLocale = useLocale();
  const locale: CounterpartyHistoryLocale = rawLocale === 'en' ? 'en' : 'vi';

  const [statusFilter, setStatusFilter] = useState<CounterpartyHistoryStatusFilter>('all');
  const wasOpenRef = useRef(open);

  useEffect(() => {
    if (open) {
      setStatusFilter('all');
    } else if (wasOpenRef.current) {
      triggerRef?.current?.focus();
    }
    wasOpenRef.current = open;
  }, [open, triggerRef]);

  const useLiveQueries = candidatesOverride === undefined;
  const targetIdentity = useMemo(
    () =>
      orgScopePending || orgScopeError
        ? null
        : extractCounterpartyIdentities(currentEnvelope, { orgMemberEmails, orgTaxCode }),
    [currentEnvelope, orgMemberEmails, orgTaxCode, orgScopePending, orgScopeError],
  );
  const lineageSearch =
    targetIdentity && targetIdentity.emails.length === 1 && targetIdentity.mstDigits.length === 0
      ? targetIdentity.emails[0]
      : undefined;

  const envelopesQuery = useQuery({
    queryKey: ['sign', 'counterparty-history-envelopes', slug],
    queryFn: () => signApi.listEnvelopes({ limit: 100 }),
    enabled: open && useLiveQueries && !orgScopePending && !orgScopeError,
    staleTime: 30_000,
  });

  const lineageQuery = useQuery({
    queryKey: ['sign', 'counterparty-history-lineage', slug, lineageSearch ?? ''],
    queryFn: () =>
      signApi.getCounterpartyLineage({
        limit: 50,
        ...(lineageSearch ? { search: lineageSearch } : {}),
      }),
    enabled: open && useLiveQueries && !orgScopePending && !orgScopeError,
    staleTime: 30_000,
  });

  const mergedLive = useMemo(() => {
    if (!useLiveQueries) return null;
    return mergeAuthorizedCounterpartyCandidates(
      envelopesQuery.data?.items,
      lineageQuery.data?.groups,
    );
  }, [useLiveQueries, envelopesQuery.data?.items, lineageQuery.data?.groups]);

  const candidates = useLiveQueries ? (mergedLive?.candidates ?? []) : (candidatesOverride ?? []);
  const authorizedEnvelopeIds = useLiveQueries
    ? mergedLive?.authorizedIds
    : authorizedEnvelopeIdsOverride;

  const history = useMemo(
    () =>
      orgScopePending || orgScopeError
        ? buildCounterpartyHistory(currentEnvelope, [], {
            includeCurrentEnvelope: true,
            authorizedEnvelopeIds,
            orgMemberEmails,
            orgTaxCode,
          })
        : buildCounterpartyHistory(currentEnvelope, candidates, {
            includeCurrentEnvelope: true,
            authorizedEnvelopeIds,
            orgMemberEmails,
            orgTaxCode,
          }),
    [currentEnvelope, candidates, authorizedEnvelopeIds, orgMemberEmails, orgTaxCode, orgScopePending, orgScopeError],
  );

  const visibleItems = useMemo(
    () => filterCounterpartyHistoryItems(history.items, statusFilter),
    [history.items, statusFilter],
  );

  const isLoading =
    loadingOverride ??
    (orgScopePending || (useLiveQueries && (envelopesQuery.isPending || lineageQuery.isPending)));

  const envelopesHardError = envelopesQuery.isError && envelopesQuery.data === undefined;
  const lineageHardError = lineageQuery.isError && lineageQuery.data === undefined;

  const resolvedError =
    errorOverride !== undefined
      ? errorOverride
      : useLiveQueries && envelopesHardError && lineageHardError
        ? errorMessage(envelopesQuery.error)
        : null;

  const lineageFailed = useLiveQueries && !resolvedError && lineageHardError;
  const emailMatchingUnavailable = lineageFailed && history.identity.emails.length > 0;
  const partialWarning =
    useLiveQueries &&
    !resolvedError &&
    !emailMatchingUnavailable &&
    (envelopesQuery.isError || lineageQuery.isError);

  const isTruncated =
    useLiveQueries &&
    Boolean(envelopesQuery.data?.hasMore || lineageQuery.data?.truncated);

  const filterLabel = (filter: CounterpartyHistoryStatusFilter): string => {
    if (filter === 'all') return t('filterAll', { count: String(history.counts.total) });
    if (filter === 'completed') {
      return t('filterCompleted', { count: String(history.counts.completed) });
    }
    if (filter === 'pending') {
      return t('filterPending', { count: String(history.counts.pending) });
    }
    return t('filterDeclined', { count: String(history.counts.declined) });
  };

  const matchBadgeLabel = (item: CounterpartyHistoryItem): string => {
    if (item.matchedBy === 'both') return t('matchBoth');
    if (item.matchedBy === 'mst') return t('matchMst');
    return t('matchEmail');
  };

  const formattedCompletedTotals = formatCounterpartyCurrencyTotals(
    history.completedTotalsByCurrency,
    locale,
    t('noAmount'),
  );

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        closeLabel={common('close')}
        className="min-w-0 w-full sm:max-w-2xl"
        data-testid="sign-counterparty-history-drawer"
      >
        <SheetHeader>
          <div className="flex flex-wrap items-center gap-2 pr-6">
            <SheetTitle className="[overflow-wrap:anywhere]">{t('drawerTitle')}</SheetTitle>
            <Badge variant="outline">{t('aiOffBadge')}</Badge>
          </div>
          <SheetDescription className="[overflow-wrap:anywhere]">
            {t('drawerDescription')}
          </SheetDescription>
        </SheetHeader>

        <SheetBody className="space-y-4">
          {history.identity.hasIdentity ? (
            <div
              className="rounded-lg border border-border bg-muted/40 p-3 space-y-2"
              data-testid="sign-counterparty-history-identity"
            >
              {history.identity.primaryName ? (
                <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">
                  {history.identity.primaryName}
                </p>
              ) : null}
              <div className="flex flex-wrap items-center gap-1.5">
                {history.identity.emails.map((email) => (
                  <Badge
                    key={email}
                    variant="secondary"
                    className="h-auto max-w-full whitespace-normal font-mono text-xs [overflow-wrap:anywhere]"
                    data-testid="sign-counterparty-history-email-chip"
                  >
                    {email}
                  </Badge>
                ))}
                {history.identity.formattedMsts.map((mst) => (
                  <Badge
                    key={mst}
                    variant="outline"
                    className="h-auto max-w-full whitespace-normal font-mono text-xs [overflow-wrap:anywhere]"
                    data-testid="sign-counterparty-history-mst-chip"
                  >
                    {t('mstChipLabel', { mst })}
                  </Badge>
                ))}
              </div>
            </div>
          ) : null}

          {resolvedError ? (
            <Alert variant="destructive" data-testid="sign-counterparty-history-error">
              <AlertDescription className="text-xs [overflow-wrap:anywhere]">
                {t('loadError', { message: resolvedError })}
              </AlertDescription>
            </Alert>
          ) : orgScopeError ? (
            <Card data-testid="sign-counterparty-history-org-error">
              <CardContent className="py-6 text-center space-y-3">
                <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">
                  {t('lineageUnavailableTitle')}
                </p>
                {onRetryOrgScope ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11"
                    data-testid="sign-counterparty-history-org-retry-btn"
                    onClick={onRetryOrgScope}
                  >
                    {t('retryButton')}
                  </Button>
                ) : null}
              </CardContent>
            </Card>
          ) : emailMatchingUnavailable ? (
            <Card data-testid="sign-counterparty-history-lineage-unavailable">
              <CardContent className="py-6 text-center space-y-3">
                <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">
                  {t('lineageUnavailableTitle')}
                </p>
                <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                  {t('partialLoadWarning')}
                </p>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11"
                  data-testid="sign-counterparty-history-retry-btn"
                  onClick={() => {
                    void lineageQuery.refetch();
                    void envelopesQuery.refetch();
                  }}
                >
                  {t('retryButton')}
                </Button>
              </CardContent>
            </Card>
          ) : isLoading ? (
            <p
              className="py-6 text-center text-sm text-muted-foreground [overflow-wrap:anywhere]"
              data-testid="sign-counterparty-history-loading"
            >
              {t('loadingText')}
            </p>
          ) : (
            <>
              <div
                className="grid grid-cols-1 gap-2 sm:grid-cols-3"
                data-testid="sign-counterparty-history-kpis"
              >
                <div
                  className="min-w-0 rounded-lg border border-border bg-muted/40 p-3"
                  data-testid="sign-counterparty-history-kpi-completed"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-muted-foreground [overflow-wrap:anywhere]">
                      {t('kpiCompleted')}
                    </span>
                    <Badge variant="success" className="tabular-nums">
                      {history.counts.completed}
                    </Badge>
                  </div>
                </div>
                <div
                  className="min-w-0 rounded-lg border border-border bg-muted/40 p-3"
                  data-testid="sign-counterparty-history-kpi-pending"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-muted-foreground [overflow-wrap:anywhere]">
                      {t('kpiPending')}
                    </span>
                    <Badge variant="warning" className="tabular-nums">
                      {history.counts.pending}
                    </Badge>
                  </div>
                </div>
                <div
                  className="min-w-0 rounded-lg border border-border bg-muted/40 p-3"
                  data-testid="sign-counterparty-history-kpi-declined"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-muted-foreground [overflow-wrap:anywhere]">
                      {t('kpiDeclined')}
                    </span>
                    <Badge variant="destructive" className="tabular-nums">
                      {history.counts.declined}
                    </Badge>
                  </div>
                </div>
              </div>

              <div
                className="rounded-lg border border-border bg-muted/40 p-3"
                data-testid="sign-counterparty-history-totals"
              >
                <p className="text-xs font-medium text-muted-foreground [overflow-wrap:anywhere]">
                  {t('completedValueHeading')}
                </p>
                <p className="mt-1 font-mono text-sm font-medium tabular-nums text-foreground [overflow-wrap:anywhere]">
                  {lineageFailed ? t('totalsUnavailable') : formattedCompletedTotals}
                </p>
              </div>

              {partialWarning ? (
                <Alert data-testid="sign-counterparty-history-partial-warning">
                  <AlertDescription className="text-xs [overflow-wrap:anywhere]">
                    {t('partialLoadWarning')}
                  </AlertDescription>
                </Alert>
              ) : null}

              {isTruncated ? (
                <p
                  className="text-xs text-muted-foreground [overflow-wrap:anywhere]"
                  data-testid="sign-counterparty-history-truncated"
                >
                  {t('truncatedNote')}
                </p>
              ) : null}

              {history.excludedConfidentialCount > 0 ? (
                <Alert data-testid="sign-counterparty-history-confidential-alert">
                  <AlertDescription className="text-xs [overflow-wrap:anywhere]">
                    {t('confidentialExcludedNote', {
                      count: String(history.excludedConfidentialCount),
                    })}
                  </AlertDescription>
                </Alert>
              ) : null}

              {history.identity.hasIdentity && history.items.length > 0 ? (
                <div
                  role="group"
                  aria-label={t('filterGroupAria')}
                  data-testid="sign-counterparty-history-filters"
                  className="flex flex-wrap items-center gap-1.5"
                >
                  {STATUS_FILTERS.map((filterKey) => (
                    <Button
                      key={filterKey}
                      type="button"
                      size="sm"
                      variant={statusFilter === filterKey ? 'default' : 'outline'}
                      className="min-h-11 text-xs"
                      aria-pressed={statusFilter === filterKey}
                      data-testid={`sign-counterparty-history-filter-${filterKey}`}
                      onClick={() => setStatusFilter(filterKey)}
                    >
                      {filterLabel(filterKey)}
                    </Button>
                  ))}
                </div>
              ) : null}

              {!history.identity.hasIdentity ? (
                <Card data-testid="sign-counterparty-history-no-identity">
                  <CardContent className="py-6 text-center space-y-1">
                    <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">
                      {t('noIdentityTitle')}
                    </p>
                    <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                      {t('noIdentityHint')}
                    </p>
                  </CardContent>
                </Card>
              ) : visibleItems.length === 0 ? (
                <Card data-testid="sign-counterparty-history-empty">
                  <CardContent className="py-6 text-center space-y-1">
                    <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">
                      {statusFilter === 'all' ? t('emptyTitle') : t('emptyFilterTitle')}
                    </p>
                    <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                      {t('emptyHint')}
                    </p>
                  </CardContent>
                </Card>
              ) : (
                <div className="space-y-2.5" data-testid="sign-counterparty-history-list">
                  {visibleItems.map((item) => {
                    const displayDate = formatCounterpartyDateDisplay(item.activityAt, locale);
                    const formattedAmount =
                      item.contractValue && item.currency
                        ? formatOverdueMoney(item.contractValue, item.currency, locale)
                        : null;

                    return (
                      <Card
                        key={item.envelopeId}
                        className="min-w-0"
                        data-testid={`sign-counterparty-history-item-${item.envelopeId}`}
                      >
                        <CardContent className="p-3.5 space-y-2.5">
                          <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                            <div className="min-w-0 flex-1 space-y-1.5">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">
                                  {item.title}
                                </p>
                                {item.isCurrent ? (
                                  <Badge variant="outline" data-testid="sign-counterparty-history-current-badge">
                                    {t('currentBadge')}
                                  </Badge>
                                ) : null}
                              </div>
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Badge variant={statusBadgeVariant(item.status)}>
                                  {statusT(item.status)}
                                </Badge>
                                <Badge variant="secondary">{matchBadgeLabel(item)}</Badge>
                                {item.isConfidential ? (
                                  <Badge variant="outline">{t('confidentialBadge')}</Badge>
                                ) : null}
                              </div>
                            </div>

                            {item.isCurrent ? (
                              <span
                                className="inline-flex min-h-11 shrink-0 items-center text-xs font-medium text-muted-foreground"
                                data-testid={`sign-counterparty-history-current-indicator-${item.envelopeId}`}
                              >
                                {t('viewingCurrent')}
                              </span>
                            ) : (
                              <Link
                                to="/$slug/sign/envelopes/$id"
                                params={{ slug, id: item.envelopeId }}
                                className={cn(
                                  buttonVariants({ variant: 'outline', size: 'sm' }),
                                  'min-h-11 shrink-0',
                                )}
                                data-testid={`sign-counterparty-history-open-${item.envelopeId}`}
                                onClick={() => onOpenChange(false)}
                              >
                                {t('openContractButton')}
                              </Link>
                            )}
                          </div>

                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                            {displayDate ? (
                              <span className="[overflow-wrap:anywhere]">
                                {t('dateLabel', { date: displayDate })}
                              </span>
                            ) : null}
                            {item.certificateCode ? (
                              <span className="font-mono [overflow-wrap:anywhere]">
                                {item.certificateCode}
                              </span>
                            ) : null}
                            {formattedAmount ? (
                              <span className="font-mono font-medium tabular-nums text-foreground [overflow-wrap:anywhere]">
                                {formattedAmount}
                              </span>
                            ) : null}
                          </div>
                        </CardContent>
                      </Card>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}
