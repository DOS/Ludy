// SPDX-License-Identifier: AGPL-3.0-only
// Counterparty contract lineage & dossier panel for Contract Vault (Slice 37 #7882, Slice 69 #8285).
// Groups contracts by external partner, displays master -> addendum/renewal/termination chains
// with latest effective terms highlighted, multi-currency financial rollups, printable dossier,
// CSV export, and quick actions (100% functional with AI off).
import { useQuery } from '@tanstack/react-query';
import { Suspense, lazy, useEffect, useMemo, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type {
  SignCounterpartyChain,
  SignCounterpartyGroup,
  SignCounterpartyLineageNode,
  SignFollowupRelationshipKind,
  SignRelationshipKind,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { cn } from '@ludy/ui/lib/utils';
import { Empty, ErrorText, TableSkeleton } from '../ui.tsx';
import { errorMessage } from '../../lib/api.ts';
import { signApi } from '../../lib/sign-api.ts';
import {
  buildCounterpartyDossierCsv,
  buildCounterpartyDossierPrintHtml,
  buildCounterpartyDossiers,
  counterpartyDossierCsvFilename,
  counterpartyDossierPrintFilename,
  downloadCounterpartyDossierCsv,
  filterCounterpartyDossiers,
  formatCurrencyTotalsInline,
  getTodayYmdVietnam,
  openPrintableCounterpartyDossier,
  sortCounterpartyDossiers,
  summarizeCounterpartyPortfolio,
  type CounterpartyDossierFilter,
  type CounterpartyDossierRecord,
  type CounterpartyDossierSort,
  type CounterpartyPortfolioSummary,
  type CounterpartyReceivablesState,
  type DossierLocale,
} from '../../lib/sign-counterparty-dossier.ts';
import { formatDecimalMoneyDisplay } from '../../lib/sign-renewal-helpers.ts';
import { toast } from '../../lib/toast.ts';

const LazyCounterpartyDossierPanel = lazy(() =>
  import('./sign-counterparty-dossier-panel.tsx').then((mod) => ({
    default: mod.SignCounterpartyDossierPanel,
  })),
);

export interface CounterpartyCompareEnvelopeOption {
  readonly id: string;
  readonly title: string;
  readonly sourceFileId: string | null;
}

export interface SignCounterpartyLineagePanelProps {
  slug: string | undefined;
  canCreateFollowupFor: (item: Pick<SignCounterpartyLineageNode, 'sourceKind' | 'status'>) => boolean;
  onOpenEnvelope: (envelopeId: string) => void;
  onCreateFollowup: (input: {
    parentEnvelopeId: string;
    parentTitle: string;
    defaultRelationshipKind: SignFollowupRelationshipKind;
    parentEffectiveDate: string | null;
    defaultExpiryDate: string | null;
    defaultContractValue: string | null;
    defaultCurrency: string | null;
  }) => void;
  onCompareVersions: (input: {
    v1EnvelopeId: string;
    v2EnvelopeId: string;
    envelopes: readonly CounterpartyCompareEnvelopeOption[];
  }) => void;
}

const STATUS_BADGE_VARIANT: Record<
  SignCounterpartyLineageNode['status'],
  'secondary' | 'warning' | 'success' | 'destructive' | 'outline'
> = {
  draft: 'secondary',
  sent: 'warning',
  in_progress: 'warning',
  completed: 'success',
  declined: 'destructive',
  voided: 'destructive',
  expired: 'outline',
};

const DEPTH_INDENT_CLASSES: readonly string[] = [
  'pl-0',
  'pl-4 sm:pl-6',
  'pl-6 sm:pl-10',
  'pl-8 sm:pl-14',
];

export function buildCounterpartyComparePair(
  chain: SignCounterpartyChain,
): { v1EnvelopeId: string; v2EnvelopeId: string; envelopes: readonly CounterpartyCompareEnvelopeOption[] } | null {
  if (chain.nodes.length < 2) return null;
  const first = chain.nodes[0]!;
  const latest =
    chain.nodes.find((n) => n.id === chain.latestTerms.sourceEnvelopeId && n.id !== first.id) ??
    chain.nodes[chain.nodes.length - 1]!;
  if (first.id === latest.id) return null;
  return {
    v1EnvelopeId: first.id,
    v2EnvelopeId: latest.id,
    envelopes: chain.nodes.map((n) => ({
      id: n.id,
      title: n.title,
      sourceFileId: n.sourceFileId,
    })),
  };
}

function ChevronIcon({ expanded }: { expanded: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={cn('size-4 shrink-0 transition-transform', expanded && 'rotate-180')}
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

function relationshipLabelKey(
  kind: SignRelationshipKind | null,
  depth: number,
):
  | 'counterparties.kindMaster'
  | 'counterparties.kindAddendum'
  | 'counterparties.kindRenewal'
  | 'counterparties.kindRevision'
  | 'counterparties.kindTermination' {
  if (kind === 'addendum') return 'counterparties.kindAddendum';
  if (kind === 'renewal') return 'counterparties.kindRenewal';
  if (kind === 'revision') return 'counterparties.kindRevision';
  if (kind === 'termination') return 'counterparties.kindTermination';
  return depth === 0 ? 'counterparties.kindMaster' : 'counterparties.kindAddendum';
}

function formatNodeMoney(value: string | null, currency: string | null): string | null {
  return formatDecimalMoneyDisplay(value, currency);
}

function CounterpartyDossierToolbar({
  summary,
  filter,
  sort,
  visibleCount,
  locale,
  receivablesCoverageNote,
  onFilterChange,
  onSortChange,
  onExportCsv,
}: {
  readonly summary: CounterpartyPortfolioSummary;
  readonly filter: CounterpartyDossierFilter;
  readonly sort: CounterpartyDossierSort;
  readonly visibleCount: number;
  readonly locale: DossierLocale;
  readonly receivablesCoverageNote: string | null;
  readonly onFilterChange: (next: CounterpartyDossierFilter) => void;
  readonly onSortChange: (next: CounterpartyDossierSort) => void;
  readonly onExportCsv: () => void;
}) {
  const td = useTranslations('sign.counterpartyDossier');
  const isReceivablesLoading = summary.receivablesState === 'loading';
  const hasFinancialSummary =
    summary.contractValuesByCurrency.length > 0 ||
    summary.outstandingReceivablesByCurrency.length > 0 ||
    summary.overdueReceivablesByCurrency.length > 0;

  return (
    <div
      data-testid="sign-counterparty-dossier-toolbar"
      aria-label={td('toolbarLabel')}
      className="space-y-2 rounded-lg border border-border bg-card p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label={td('toolbarLabel')}>
          <Button
            type="button"
            size="sm"
            variant={filter === 'all' ? 'secondary' : 'outline'}
            aria-pressed={filter === 'all'}
            className="min-h-11 text-xs"
            data-testid="counterparty-dossier-filter-all"
            onClick={() => onFilterChange('all')}
          >
            {td('filterAll', { count: String(summary.totalCounterparties) })}
          </Button>
          <Button
            type="button"
            size="sm"
            variant={filter === 'expiring' ? 'secondary' : 'outline'}
            aria-pressed={filter === 'expiring'}
            className="min-h-11 text-xs"
            data-testid="counterparty-dossier-filter-expiring"
            onClick={() => onFilterChange('expiring')}
          >
            {td('filterExpiring', { count: String(summary.expiringCounterparties) })}
          </Button>
          <Button
            type="button"
            size="sm"
            variant={filter === 'overdue_payment' ? 'secondary' : 'outline'}
            aria-pressed={filter === 'overdue_payment'}
            className="min-h-11 text-xs"
            data-testid="counterparty-dossier-filter-overdue"
            onClick={() => onFilterChange('overdue_payment')}
          >
            {td('filterOverduePayment', { count: String(summary.overduePaymentCounterparties) })}
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <NativeSelect
            aria-label={td('sortLabel')}
            value={sort}
            onChange={(event) => onSortChange(event.target.value as CounterpartyDossierSort)}
            data-testid="counterparty-dossier-sort"
            className="min-w-[180px]"
          >
            <NativeSelectOption value="activity">{td('sortActivity')}</NativeSelectOption>
            <NativeSelectOption value="expiring_soon">{td('sortExpiringSoon')}</NativeSelectOption>
            <NativeSelectOption value="overdue_exposure">{td('sortOverdueExposure')}</NativeSelectOption>
          </NativeSelect>

          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11 shrink-0 text-xs"
            disabled={visibleCount === 0 || isReceivablesLoading}
            data-testid="counterparty-dossier-export-csv"
            onClick={onExportCsv}
          >
            {td('exportCsvButton')}
          </Button>
        </div>
      </div>

      {receivablesCoverageNote ? (
        <p
          data-testid="counterparty-dossier-toolbar-coverage-notice"
          className="text-xs text-muted-foreground"
        >
          {receivablesCoverageNote}
        </p>
      ) : null}

      {hasFinancialSummary ? (
        <div
          data-testid="counterparty-dossier-portfolio-strip"
          className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-border/60 pt-2 text-xs"
        >
          {summary.contractValuesByCurrency.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-muted-foreground">{td('portfolioValueLabel')}</span>
              <span className="font-mono font-semibold tabular-nums text-foreground">
                {formatCurrencyTotalsInline(summary.contractValuesByCurrency, locale)}
              </span>
            </div>
          ) : null}
          {summary.outstandingReceivablesByCurrency.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-muted-foreground">{td('portfolioOutstandingLabel')}</span>
              <span className="font-mono font-semibold tabular-nums text-foreground">
                {formatCurrencyTotalsInline(summary.outstandingReceivablesByCurrency, locale)}
              </span>
            </div>
          ) : null}
          {summary.overdueReceivablesByCurrency.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-muted-foreground">{td('portfolioOverdueLabel')}</span>
              <Badge variant="destructive" className="font-mono text-xs tabular-nums">
                {formatCurrencyTotalsInline(summary.overdueReceivablesByCurrency, locale)}
              </Badge>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function CounterpartyDossierSummaryBar({
  dossier,
  orgLabel,
  todayYmd,
  locale,
  receivablesCoverageNote,
  onOpenDossier,
}: {
  readonly dossier: CounterpartyDossierRecord;
  readonly orgLabel: string;
  readonly todayYmd: string;
  readonly locale: DossierLocale;
  readonly receivablesCoverageNote: string | null;
  readonly onOpenDossier: (dossier: CounterpartyDossierRecord) => void;
}) {
  const td = useTranslations('sign.counterpartyDossier');
  const isReceivablesLoading = dossier.receivablesState === 'loading';

  const handlePrint = () => {
    if (isReceivablesLoading) return;
    const html = buildCounterpartyDossierPrintHtml({
      dossier,
      orgLabel,
      locale,
      generatedAtIso: `${todayYmd}T00:00:00.000Z`,
      receivablesCoverageNote,
    });
    const opened = openPrintableCounterpartyDossier(
      html,
      counterpartyDossierPrintFilename(todayYmd, dossier.displayName),
    );
    toast(opened ? td('printOpenedToast') : td('printFallbackToast'), 'success');
  };

  const handleExportSingleCsv = () => {
    if (isReceivablesLoading) return;
    const csv = buildCounterpartyDossierCsv([dossier], locale);
    downloadCounterpartyDossierCsv(
      counterpartyDossierCsvFilename(todayYmd, dossier.displayName),
      csv,
    );
    toast(td('exportCsvSuccess', { count: '1' }), 'success');
  };

  return (
    <div
      data-testid={`counterparty-dossier-summary-${dossier.counterpartyKey}`}
      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/80 bg-muted/20 px-3 py-2"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        {dossier.contractValuesByCurrency.length > 0 ? (
          <Badge variant="outline" className="font-mono text-xs tabular-nums">
            {td('contractValueBadge', {
              value: formatCurrencyTotalsInline(dossier.contractValuesByCurrency, locale),
            })}
          </Badge>
        ) : null}
        {dossier.outstandingReceivablesByCurrency.length > 0 ? (
          <Badge
            variant={dossier.overdueItemCount > 0 ? 'warning' : 'secondary'}
            className="font-mono text-xs tabular-nums"
          >
            {td('outstandingBadge', {
              value: formatCurrencyTotalsInline(dossier.outstandingReceivablesByCurrency, locale),
            })}
          </Badge>
        ) : null}
        {dossier.overdueItemCount > 0 ? (
          <Badge variant="destructive" className="text-xs tabular-nums">
            {td('overdueBadge', { count: String(dossier.overdueItemCount) })}
          </Badge>
        ) : null}
        {dossier.reportedPaidCount > 0 ? (
          <Badge variant="warning" className="text-xs tabular-nums">
            {td('reportedPaidBadge', { count: String(dossier.reportedPaidCount) })}
          </Badge>
        ) : null}
        {dossier.expiredCount > 0 ? (
          <Badge variant="destructive" className="text-xs tabular-nums">
            {td('expiredBadge', { count: String(dossier.expiredCount) })}
          </Badge>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-2 shrink-0">
        <Button
          type="button"
          size="sm"
          variant="secondary"
          className="min-h-11 text-xs"
          data-testid={`counterparty-open-dossier-${dossier.counterpartyKey}`}
          onClick={() => onOpenDossier(dossier)}
        >
          {td('openDossierButton')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="min-h-11 text-xs"
          disabled={isReceivablesLoading}
          data-testid={`counterparty-print-dossier-${dossier.counterpartyKey}`}
          onClick={handlePrint}
        >
          {td('printDossierButton')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="min-h-11 text-xs"
          disabled={isReceivablesLoading}
          data-testid={`counterparty-csv-dossier-${dossier.counterpartyKey}`}
          onClick={handleExportSingleCsv}
        >
          {td('exportCsvPartnerButton')}
        </Button>
      </div>
    </div>
  );
}

export function SignCounterpartyLineagePanel({
  slug,
  canCreateFollowupFor,
  onOpenEnvelope,
  onCreateFollowup,
  onCompareVersions,
}: SignCounterpartyLineagePanelProps) {
  const t = useTranslations('sign');
  const localeRaw = useLocale();
  const locale: DossierLocale = localeRaw === 'en' ? 'en' : 'vi';
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [expandedOverrides, setExpandedOverrides] = useState<Record<string, boolean>>({});
  const [dossierFilter, setDossierFilter] = useState<CounterpartyDossierFilter>('all');
  const [dossierSort, setDossierSort] = useState<CounterpartyDossierSort>('activity');
  const [selectedDossierKey, setSelectedDossierKey] = useState<string | null>(null);

  useEffect(() => {
    setSelectedDossierKey(null);
    setExpandedOverrides({});
    setDossierFilter('all');
    setSearchInput('');
    setDebouncedSearch('');
  }, [slug]);

  useEffect(() => {
    const next = searchInput.trim();
    if (next.length === 0) {
      setDebouncedSearch('');
      return;
    }
    const timer = setTimeout(() => setDebouncedSearch(next), 200);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const trimmedSearch = debouncedSearch;

  const lineageQuery = useQuery({
    queryKey: ['sign', 'counterparty-lineage', slug, trimmedSearch],
    queryFn: () =>
      signApi.getCounterpartyLineage(trimmedSearch.length > 0 ? { search: trimmedSearch } : {}),
  });

  const canListInstallments = typeof signApi.listPortfolioInstallments === 'function';
  const installmentsQuery = useQuery({
    queryKey: ['sign', 'counterparty-dossier-installments', slug],
    queryFn: () => signApi.listPortfolioInstallments({ bucket: 'all', limit: 100 }),
    enabled: canListInstallments,
    staleTime: 30_000,
  });

  const canListRenewals = typeof signApi.listRenewalEnvelopes === 'function';
  const renewalsQuery = useQuery({
    queryKey: ['sign', 'renewals', slug],
    queryFn: () => signApi.listRenewalEnvelopes({ limit: 100 }),
    enabled: canListRenewals,
    staleTime: 30_000,
  });

  const groups = useMemo<readonly SignCounterpartyGroup[]>(
    () => lineageQuery.data?.groups ?? [],
    [lineageQuery.data],
  );

  const todayYmd = installmentsQuery.data?.todayYmd || getTodayYmdVietnam();
  const orgLabel = installmentsQuery.data?.orgName || slug || 'Ludy';

  const installmentsLoading =
    canListInstallments && installmentsQuery.isPending && !installmentsQuery.data;
  const renewalsLoading = canListRenewals && renewalsQuery.isPending && !renewalsQuery.data;
  const installmentsReady = canListInstallments && Boolean(installmentsQuery.data);
  const renewalsReady = canListRenewals && Boolean(renewalsQuery.data);
  const installmentsFailed = canListInstallments && installmentsQuery.isError;
  const renewalsFailed = canListRenewals && renewalsQuery.isError;
  const installmentsTruncated = Boolean(
    installmentsQuery.data &&
      installmentsQuery.data.totalMatched > installmentsQuery.data.items.length,
  );
  const renewalsTruncated = Boolean(
    renewalsQuery.data && renewalsQuery.data.items.length >= 100,
  );
  const depositsTruncated = Boolean(
    renewalsQuery.data && (renewalsQuery.data.deposits?.length ?? 0) >= 100,
  );

  const receivablesState: CounterpartyReceivablesState =
    !canListInstallments && !canListRenewals
      ? 'unavailable'
      : installmentsLoading || renewalsLoading
        ? 'loading'
        : !installmentsReady && !renewalsReady
          ? 'unavailable'
          : installmentsTruncated ||
              renewalsTruncated ||
              depositsTruncated ||
              installmentsFailed ||
              renewalsFailed ||
              !canListInstallments ||
              !canListRenewals
            ? 'partial'
            : 'ready';

  const receivablesCoverageNote =
    receivablesState === 'loading'
      ? t('counterpartyDossier.receivablesLoadingNotice')
      : receivablesState === 'unavailable' && (canListInstallments || canListRenewals)
        ? t('counterpartyDossier.receivablesUnavailableNotice')
        : receivablesState === 'partial'
          ? t('counterpartyDossier.receivablesPartialNotice')
          : null;

  const lineageTruncated = Boolean(lineageQuery.data?.truncated);
  const allowIdentityFallback = trimmedSearch.length === 0 && !lineageTruncated;

  const allDossiers = useMemo(
    () =>
      buildCounterpartyDossiers({
        groups,
        installments: installmentsQuery.data?.items,
        deposits: renewalsQuery.data?.deposits,
        renewalItems: renewalsQuery.data?.items,
        todayYmd,
        allowIdentityFallback,
        lineageTruncated,
        receivablesState,
      }),
    [
      groups,
      installmentsQuery.data?.items,
      renewalsQuery.data?.deposits,
      renewalsQuery.data?.items,
      todayYmd,
      allowIdentityFallback,
      lineageTruncated,
      receivablesState,
    ],
  );

  const portfolioSummary = useMemo(
    () => summarizeCounterpartyPortfolio(allDossiers, receivablesState),
    [allDossiers, receivablesState],
  );

  const visibleDossiers = useMemo(
    () =>
      sortCounterpartyDossiers(
        filterCounterpartyDossiers(allDossiers, dossierFilter),
        dossierSort,
      ),
    [allDossiers, dossierFilter, dossierSort],
  );

  const selectedDossier = useMemo(
    () =>
      selectedDossierKey
        ? (allDossiers.find((d) => d.counterpartyKey === selectedDossierKey) ?? null)
        : null,
    [allDossiers, selectedDossierKey],
  );

  const handleExportVisibleCsv = () => {
    if (visibleDossiers.length === 0 || receivablesState === 'loading') return;
    const csv = buildCounterpartyDossierCsv(visibleDossiers, locale);
    downloadCounterpartyDossierCsv(counterpartyDossierCsvFilename(todayYmd), csv);
    toast(t('counterpartyDossier.exportCsvSuccess', { count: String(visibleDossiers.length) }), 'success');
  };

  const isGroupExpanded = (groupKey: string, index: number): boolean => {
    const override = expandedOverrides[groupKey];
    if (override !== undefined) return override;
    return trimmedSearch.length > 0 || visibleDossiers.length === 1 || index === 0;
  };

  const toggleGroup = (groupKey: string, currentlyExpanded: boolean) => {
    setExpandedOverrides((prev) => ({
      ...prev,
      [groupKey]: !currentlyExpanded,
    }));
  };

  return (
    <section
      className="space-y-4 min-w-0"
      data-testid="sign-counterparty-lineage-panel"
      aria-label={t('tabs.counterparties')}
    >
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1">
          <Input
            type="search"
            value={searchInput}
            onChange={(event) => setSearchInput(event.target.value)}
            placeholder={t('counterparties.searchPlaceholder')}
            aria-label={t('counterparties.searchPlaceholder')}
            className="min-h-11 w-full"
            data-testid="sign-counterparties-search"
          />
        </div>
        {searchInput.length > 0 ? (
          <Button
            type="button"
            variant="outline"
            className="min-h-11 shrink-0"
            onClick={() => setSearchInput('')}
          >
            {t('counterparties.clearSearch')}
          </Button>
        ) : null}
      </div>

      {lineageQuery.isLoading ? <TableSkeleton columns={3} rows={3} /> : null}
      {lineageQuery.isError ? <ErrorText>{errorMessage(lineageQuery.error)}</ErrorText> : null}

      {!lineageQuery.isLoading && !lineageQuery.isError && groups.length === 0 ? (
        <Empty
          title={trimmedSearch.length > 0 ? t('counterparties.emptySearchTitle') : t('counterparties.emptyTitle')}
          hint={trimmedSearch.length > 0 ? t('counterparties.emptySearchHint') : t('counterparties.emptyHint')}
        />
      ) : null}

      {!lineageQuery.isLoading && !lineageQuery.isError && groups.length > 0 ? (
        <div className="space-y-3">
          <CounterpartyDossierToolbar
            summary={portfolioSummary}
            filter={dossierFilter}
            sort={dossierSort}
            visibleCount={visibleDossiers.length}
            locale={locale}
            receivablesCoverageNote={receivablesCoverageNote}
            onFilterChange={setDossierFilter}
            onSortChange={setDossierSort}
            onExportCsv={handleExportVisibleCsv}
          />

          {lineageQuery.data?.truncated ? (
            <p className="text-xs text-muted-foreground">{t('counterparties.truncatedNotice')}</p>
          ) : null}

          {visibleDossiers.length === 0 ? (
            <div
              className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-border bg-card p-6 text-center"
              data-testid="counterparty-dossier-empty-filter"
            >
              <p className="text-sm font-medium text-foreground">
                {t('counterpartyDossier.emptyFilterTitle')}
              </p>
              <p className="text-xs text-muted-foreground">
                {t('counterpartyDossier.emptyFilterHint')}
              </p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11 text-xs"
                onClick={() => setDossierFilter('all')}
              >
                {t('counterpartyDossier.resetFilterButton')}
              </Button>
            </div>
          ) : null}

          {visibleDossiers.map((dossier, groupIndex) => {
            const group = dossier.group;
            const expanded = isGroupExpanded(group.counterpartyKey, groupIndex);
            return (
              <Card
                key={group.counterpartyKey}
                className="overflow-hidden border-border bg-card"
                data-testid={`counterparty-group-${group.counterpartyKey}`}
              >
                <div className="border-b border-border/60">
                  <button
                    type="button"
                    aria-expanded={expanded}
                    aria-label={
                      expanded
                        ? t('counterparties.collapsePartner', { name: group.displayName })
                        : t('counterparties.expandPartner', { name: group.displayName })
                    }
                    onClick={() => toggleGroup(group.counterpartyKey, expanded)}
                    className="flex min-h-11 w-full flex-wrap items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    data-testid="counterparty-group-toggle"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <p className="truncate text-sm font-semibold text-foreground">{group.displayName}</p>
                      {group.email ? (
                        <p className="truncate text-xs text-muted-foreground">{group.email}</p>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant="secondary" className="text-xs">
                        {t('counterparties.totalContracts', { count: String(group.totalContracts) })}
                      </Badge>
                      <Badge variant="outline" className="text-xs">
                        {t('counterparties.activeCount', { count: String(group.activeCount) })}
                      </Badge>
                      {dossier.expiringCount > 0 ? (
                        <Badge variant="warning" className="text-xs">
                          {t('counterparties.expiringCount', { count: String(dossier.expiringCount) })}
                        </Badge>
                      ) : null}
                      {dossier.overdueItemCount > 0 ? (
                        <Badge variant="destructive" className="text-xs tabular-nums">
                          {t('counterpartyDossier.overdueBadge', {
                            count: String(dossier.overdueItemCount),
                          })}
                        </Badge>
                      ) : null}
                      <ChevronIcon expanded={expanded} />
                    </div>
                  </button>
                </div>

                {expanded ? (
                  <CardContent className="space-y-4 p-4">
                    <CounterpartyDossierSummaryBar
                      dossier={dossier}
                      orgLabel={orgLabel}
                      todayYmd={todayYmd}
                      locale={locale}
                      receivablesCoverageNote={receivablesCoverageNote}
                      onOpenDossier={(picked) => setSelectedDossierKey(picked.counterpartyKey)}
                    />
                    {group.chains.map((chain) => {
                      const comparePair = buildCounterpartyComparePair(chain);
                      const latestMoney = formatNodeMoney(
                        chain.latestTerms.contractValue,
                        chain.latestTerms.currency,
                      );

                      return (
                        <div
                          key={chain.rootEnvelopeId}
                          className="space-y-3 rounded-lg border border-border bg-muted/20 p-3"
                          data-testid={`counterparty-chain-${chain.rootEnvelopeId}`}
                        >
                          <div
                            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/80 bg-card px-3 py-2"
                            data-testid="counterparty-latest-terms"
                          >
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <Badge variant="success" className="text-xs">
                                  {t('counterparties.latestTermsBadge')}
                                </Badge>
                                {chain.latestTerms.isExpiringSoon ? (
                                  <Badge variant="warning" className="text-xs">
                                    {t('counterparties.statusExpiringSoon')}
                                  </Badge>
                                ) : null}
                                {chain.latestTerms.isExpired ? (
                                  <Badge variant="destructive" className="text-xs">
                                    {t('counterparties.statusExpired')}
                                  </Badge>
                                ) : null}
                                <span className="truncate text-xs font-medium text-foreground">
                                  {chain.latestTerms.sourceTitle}
                                </span>
                              </div>
                              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                                {chain.latestTerms.expiryDate ? (
                                  <span>
                                    {t('counterparties.latestTermsExpiry', {
                                      date: chain.latestTerms.expiryDate,
                                    })}
                                  </span>
                                ) : null}
                                {latestMoney ? (
                                  <span className="font-medium text-foreground">
                                    {t('counterparties.latestTermsValue', { value: latestMoney })}
                                  </span>
                                ) : null}
                                {!chain.latestTerms.expiryDate && !latestMoney ? (
                                  <span>{t('counterparties.latestTermsNoDates')}</span>
                                ) : null}
                              </div>
                            </div>

                            {comparePair ? (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                className="min-h-11 shrink-0 text-xs"
                                onClick={() => onCompareVersions(comparePair)}
                                data-testid="counterparty-compare-versions"
                              >
                                {t('counterparties.compareVersions')}
                              </Button>
                            ) : null}
                          </div>

                          <ol className="space-y-2" aria-label={group.displayName}>
                            {chain.nodes.map((node) => {
                              const indentClass =
                                DEPTH_INDENT_CLASSES[Math.min(node.depth, DEPTH_INDENT_CLASSES.length - 1)]!;
                              const nodeMoney = formatNodeMoney(node.contractValue, node.currency);
                              const allowFollowup = canCreateFollowupFor(node);

                              return (
                                <li
                                  key={node.id}
                                  className={cn('min-w-0', indentClass)}
                                  data-testid={`counterparty-node-${node.id}`}
                                  data-depth={String(node.depth)}
                                >
                                  <div className="flex flex-col gap-2 rounded-md border border-border/70 bg-card p-3 sm:flex-row sm:items-center sm:justify-between">
                                    <div className="min-w-0 flex-1 space-y-1">
                                      <div className="flex flex-wrap items-center gap-1.5">
                                        <Badge
                                          variant={node.depth === 0 ? 'secondary' : 'outline'}
                                          className="text-xs"
                                        >
                                          {t(relationshipLabelKey(node.relationshipKind, node.depth))}
                                        </Badge>
                                        <Badge variant={STATUS_BADGE_VARIANT[node.status]} className="text-xs">
                                          {t(`statuses.${node.status}`)}
                                        </Badge>
                                      </div>
                                      <p className="break-words text-sm font-medium text-foreground">
                                        {node.title}
                                      </p>
                                      {node.expiryDate || nodeMoney ? (
                                        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                                          {node.expiryDate ? (
                                            <span>
                                              {t('counterparties.latestTermsExpiry', { date: node.expiryDate })}
                                            </span>
                                          ) : null}
                                          {nodeMoney ? (
                                            <span>
                                              {t('counterparties.latestTermsValue', { value: nodeMoney })}
                                            </span>
                                          ) : null}
                                        </div>
                                      ) : null}
                                    </div>

                                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                                      <Button
                                        type="button"
                                        variant="outline"
                                        size="sm"
                                        className="min-h-11 text-xs"
                                        onClick={() => onOpenEnvelope(node.id)}
                                        data-testid={`counterparty-open-${node.id}`}
                                      >
                                        {t('counterparties.openEnvelope')}
                                      </Button>
                                      {allowFollowup ? (
                                        <>
                                          <Button
                                            type="button"
                                            variant="secondary"
                                            size="sm"
                                            className="min-h-11 text-xs"
                                            onClick={() =>
                                              onCreateFollowup({
                                                parentEnvelopeId: node.id,
                                                parentTitle: node.title,
                                                defaultRelationshipKind: 'renewal',
                                                parentEffectiveDate: node.effectiveDate,
                                                defaultExpiryDate: node.expiryDate,
                                                defaultContractValue: node.contractValue,
                                                defaultCurrency: node.currency,
                                              })
                                            }
                                            data-testid={`counterparty-renewal-${node.id}`}
                                          >
                                            {t('counterparties.createRenewal')}
                                          </Button>
                                          <Button
                                            type="button"
                                            variant="outline"
                                            size="sm"
                                            className="min-h-11 text-xs"
                                            onClick={() =>
                                              onCreateFollowup({
                                                parentEnvelopeId: node.id,
                                                parentTitle: node.title,
                                                defaultRelationshipKind: 'addendum',
                                                parentEffectiveDate: node.effectiveDate,
                                                defaultExpiryDate: node.expiryDate,
                                                defaultContractValue: node.contractValue,
                                                defaultCurrency: node.currency,
                                              })
                                            }
                                            data-testid={`counterparty-addendum-${node.id}`}
                                          >
                                            {t('counterparties.createAddendum')}
                                          </Button>
                                        </>
                                      ) : null}
                                    </div>
                                  </div>
                                </li>
                              );
                            })}
                          </ol>
                        </div>
                      );
                    })}
                  </CardContent>
                ) : null}
              </Card>
            );
          })}
        </div>
      ) : null}

      {selectedDossier ? (
        <Suspense fallback={null}>
          <LazyCounterpartyDossierPanel
            key={`${slug ?? ''}:${selectedDossier.counterpartyKey}`}
            open={true}
            onOpenChange={(nextOpen) => {
              if (!nextOpen) setSelectedDossierKey(null);
            }}
            dossier={selectedDossier}
            orgLabel={orgLabel}
            todayYmd={todayYmd}
            receivablesCoverageNote={receivablesCoverageNote}
            canCreateFollowupFor={canCreateFollowupFor}
            onOpenEnvelope={onOpenEnvelope}
            onCreateFollowup={onCreateFollowup}
            onCompareVersions={onCompareVersions}
          />
        </Suspense>
      ) : null}
    </section>
  );
}
