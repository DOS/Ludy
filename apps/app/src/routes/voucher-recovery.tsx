// SPDX-License-Identifier: AGPL-3.0-only
// Reversed & Voided Voucher Recovery Hub (/$slug/accounting/recovery, Wave 70c, Refs #8127):
// Lists voided purchase/sales documents and reversed cash/bank/journal vouchers within 1-365 days,
// with safe 1-click "Recreate as new draft" preserving 100% ledger immutability and human approval.
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type {
  LyActionDraftContract,
  VoucherRecoveryFilterKind,
  VoucherRecoveryItem,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { Empty, PageCanvas, PageHeader } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import { formatMoney } from '../lib/format.ts';
import { saveLyVoucherPrefill } from '../lib/ly-action-prefill.ts';
import {
  buildVoucherRecoveryCsv,
  downloadVoucherRecoveryCsv,
  filterVoucherRecoveryItems,
  voucherRecoveryCsvFilename,
  type VoucherRecoveryCsvLabels,
} from '../lib/voucher-recovery-csv.ts';

const DAY_WINDOW_OPTIONS = [30, 90, 180, 365] as const;
const VOUCHER_RECOVERY_QUERY_LIMIT = 200;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const FILTER_TABS: readonly VoucherRecoveryFilterKind[] = [
  'all',
  'document',
  'cash_voucher',
  'journal_voucher',
];

function buildCashVoucherRecoveryDraft(item: VoucherRecoveryItem): LyActionDraftContract {
  const prefill: LyActionDraftContract['prefill'] = {
    voucherType: item.voucherType ?? 'cash_payment',
    amount: item.amount,
    memo: item.recoveryMemo,
    ...(item.partyId ? { partyId: item.partyId } : {}),
    ...(item.partyName ? { partyName: item.partyName } : {}),
  };
  return {
    intent: 'prefill_cash_voucher',
    targetPath: '/vouchers',
    prefill,
    summaryVi: item.recoveryMemo,
    summaryEn: item.recoveryMemo,
    confidence: 'high',
    source: 'deterministic',
  };
}

function renderStatValue(count: number | undefined, isLoading: boolean, isError: boolean) {
  if (isLoading) {
    return <Skeleton className="h-7 w-12" />;
  }
  if (isError) {
    return (
      <span className="font-mono text-destructive tabular-nums" data-testid="recovery-stat-error">
        -
      </span>
    );
  }
  return <span className="font-mono tabular-nums">{String(count ?? 0)}</span>;
}

export function VoucherRecoveryPage() {
  const t = useTranslations('voucherRecovery');
  const f = useFormat();
  const locale = useLocale();
  const navigate = useNavigate();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const entity = useChosenEntity();

  const [days, setDays] = useState<number>(90);
  const [activeKind, setActiveKind] = useState<VoucherRecoveryFilterKind>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchInputId = useId();

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const queryInput = entity.legalEntityId
    ? {
        days,
        kind: 'all' as const,
        limit: VOUCHER_RECOVERY_QUERY_LIMIT,
        legalEntityId: entity.legalEntityId,
      }
    : {
        days,
        kind: 'all' as const,
        limit: VOUCHER_RECOVERY_QUERY_LIMIT,
      };

  const recoveryQuery = useQuery({
    ...orpc.financeRecovery.voidedList.queryOptions({ input: queryInput }),
    enabled: entity.ready,
  });

  const data = recoveryQuery.data;
  const counts = data?.counts;
  const allItems = useMemo(() => data?.items ?? [], [data?.items]);
  const totalWindowCount = Math.max(counts?.total ?? 0, allItems.length);
  const isExplicitlyTruncated =
    !recoveryQuery.isLoading && !recoveryQuery.isError && totalWindowCount > allItems.length;
  const isAtQueryCap =
    !recoveryQuery.isLoading &&
    !recoveryQuery.isError &&
    !isExplicitlyTruncated &&
    allItems.length >= VOUCHER_RECOVERY_QUERY_LIMIT;

  const visibleItems = useMemo(
    () => filterVoucherRecoveryItems(allItems, activeKind, searchQuery),
    [allItems, activeKind, searchQuery],
  );

  const hasSearch = searchQuery.trim() !== '';
  const hasActiveFilters = hasSearch || activeKind !== 'all';
  const canExportCsv = !recoveryQuery.isLoading && !recoveryQuery.isError && visibleItems.length > 0;

  const handleExportCsv = () => {
    if (!canExportCsv) return;
    const labels: VoucherRecoveryCsvLabels = {
      headers: {
        reference: t('csv.headers.reference'),
        kind: t('csv.headers.kind'),
        voucherDate: t('csv.headers.voucherDate'),
        reversedDate: t('csv.headers.reversedDate'),
        reversedAt: t('csv.headers.reversedAt'),
        partyName: t('csv.headers.partyName'),
        amount: t('csv.headers.amount'),
        currency: t('csv.headers.currency'),
        cashAccount: t('csv.headers.cashAccount'),
        originalMemo: t('csv.headers.originalMemo'),
        reason: t('csv.headers.reason'),
        originalEntryId: t('csv.headers.originalEntryId'),
        reversalEntryId: t('csv.headers.reversalEntryId'),
        voucherId: t('csv.headers.voucherId'),
      },
      itemKind: {
        purchaseDocument: t('itemKind.purchaseDocument'),
        saleDocument: t('itemKind.saleDocument'),
        cashVoucher: t('itemKind.cashVoucher'),
        journalVoucher: t('itemKind.journalVoucher'),
      },
    };
    const csv = buildVoucherRecoveryCsv(visibleItems, labels);
    const filename = voucherRecoveryCsvFilename({
      orgSlug: slug,
      days,
      kind: activeKind,
    });
    downloadVoucherRecoveryCsv(filename, csv);
  };

  const handleRecreate = (item: VoucherRecoveryItem) => {
    if (item.kind === 'cash_voucher') {
      const note = t('prefillNote', {
        reference: item.reference,
        date: f.date(item.reversedDate),
      });
      saveLyVoucherPrefill(slug, buildCashVoucherRecoveryDraft(item), note);
      void navigate({ to: '/$slug/vouchers', params: { slug } });
      return;
    }

    if (typeof globalThis.navigator?.clipboard?.writeText === 'function') {
      void globalThis.navigator.clipboard.writeText(item.recoveryMemo).catch(() => {});
      setCopiedId(item.id);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        setCopiedId(null);
        copyTimerRef.current = null;
      }, 2500);
    }

    if (item.kind === 'document') {
      if (item.direction === 'sale') {
        void navigate({ to: '/$slug/sales-invoices', params: { slug } });
        return;
      }
      void navigate({ to: '/$slug/documents', params: { slug } });
      return;
    }

    void navigate({ to: '/$slug/journal', params: { slug } });
  };

  const kindLabel = (item: VoucherRecoveryItem): string => {
    if (item.kind === 'document') {
      return item.direction === 'sale' ? t('itemKind.saleDocument') : t('itemKind.purchaseDocument');
    }
    if (item.kind === 'cash_voucher') {
      return t('itemKind.cashVoucher');
    }
    return t('itemKind.journalVoucher');
  };

  return (
    <PageCanvas>
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor="voucher-recovery-days" className="text-xs font-medium text-muted-foreground">
              {t('windowLabel')}
            </label>
            <NativeSelect
              id="voucher-recovery-days"
              className="w-44 [&_select]:min-h-11"
              value={String(days)}
              onChange={(event) => setDays(Number(event.target.value))}
              data-testid="recovery-days-select"
            >
              {DAY_WINDOW_OPTIONS.map((option) => (
                <NativeSelectOption key={option} value={String(option)}>
                  {t('windowDays', { days: String(option) })}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 max-md:min-h-11"
              disabled={!canExportCsv}
              onClick={handleExportCsv}
              data-testid="recovery-export-csv"
            >
              {t('exportCsvAction')}
            </Button>
            <Link
              to="/$slug/accounting"
              params={{ slug }}
              className="inline-flex min-h-11 items-center rounded-md border border-border bg-background px-3 py-2 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="recovery-back-workbench"
            >
              {t('backToWorkbench')}
            </Link>
          </div>
        }
      />

      <Card className="accounting-panel-reveal mb-4 border-border bg-muted/30 p-3.5" data-testid="recovery-immutability-notice">
        <p className="text-xs leading-relaxed text-muted-foreground">{t('immutabilityNotice')}</p>
      </Card>

      <StatStrip columns={4} className="mb-4" data-testid="recovery-stat-strip">
        <StatCard
          label={t('stats.total')}
          value={renderStatValue(counts?.total, recoveryQuery.isLoading, recoveryQuery.isError)}
          hint={t('stats.windowHint', { days: String(days) })}
          onClick={() => setActiveKind('all')}
          active={activeKind === 'all'}
        />
        <StatCard
          label={t('stats.document')}
          value={renderStatValue(counts?.document, recoveryQuery.isLoading, recoveryQuery.isError)}
          hint={t('stats.documentHint')}
          onClick={() => setActiveKind('document')}
          active={activeKind === 'document'}
        />
        <StatCard
          label={t('stats.cashVoucher')}
          value={renderStatValue(counts?.cashVoucher, recoveryQuery.isLoading, recoveryQuery.isError)}
          hint={t('stats.cashVoucherHint')}
          onClick={() => setActiveKind('cash_voucher')}
          active={activeKind === 'cash_voucher'}
        />
        <StatCard
          label={t('stats.journalVoucher')}
          value={renderStatValue(counts?.journalVoucher, recoveryQuery.isLoading, recoveryQuery.isError)}
          hint={t('stats.journalVoucherHint')}
          onClick={() => setActiveKind('journal_voucher')}
          active={activeKind === 'journal_voucher'}
        />
      </StatStrip>

      <div className="mb-4 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-1 flex-wrap items-center gap-2">
          <label htmlFor={searchInputId} className="sr-only">
            {t('searchLabel')}
          </label>
          <Input
            id={searchInputId}
            type="search"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            placeholder={t('searchPlaceholder')}
            className="min-h-11 min-w-56 flex-1 max-md:min-h-11"
            data-testid="recovery-search-input"
          />
          {searchQuery !== '' && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-11 max-md:min-h-11"
              onClick={() => setSearchQuery('')}
              data-testid="recovery-search-clear"
            >
              {t('clearSearch')}
            </Button>
          )}
        </div>
        {!recoveryQuery.isLoading && !recoveryQuery.isError && (
          <p
            className="text-xs text-muted-foreground tabular-nums"
            role="status"
            aria-live="polite"
            data-testid="recovery-result-count"
          >
            {t('resultCount', {
              shown: String(visibleItems.length),
              total: String(totalWindowCount),
            })}
          </p>
        )}
      </div>

      {(isExplicitlyTruncated || isAtQueryCap) && (
        <Alert className="accounting-panel-reveal mb-4" data-testid="recovery-truncated-notice">
          <AlertDescription className="text-xs">
            {isExplicitlyTruncated
              ? t('truncatedNotice', {
                  loaded: String(allItems.length),
                  total: String(totalWindowCount),
                })
              : t('truncatedCapNotice', { loaded: String(allItems.length) })}
          </AlertDescription>
        </Alert>
      )}

      <Tabs
        className="gap-4"
        value={activeKind}
        onValueChange={(value) => setActiveKind(value as VoucherRecoveryFilterKind)}
      >
        <div className="-mb-1 overflow-x-auto pb-1">
          <TabsList
            variant="line"
            aria-label={t('tabsAria')}
            className="h-auto w-max min-w-full justify-start border-b group-data-horizontal/tabs:h-auto"
            data-testid="recovery-kind-tabs"
          >
            {FILTER_TABS.map((tab) => {
              const isSelected = activeKind === tab;
              const tabCount =
                tab === 'all'
                  ? counts?.total
                  : tab === 'document'
                    ? counts?.document
                    : tab === 'cash_voucher'
                      ? counts?.cashVoucher
                      : counts?.journalVoucher;

              return (
                <TabsTrigger
                  key={tab}
                  value={tab}
                  className="min-h-11 flex-none px-3 max-md:min-h-11"
                  data-testid={`recovery-tab-${tab}`}
                >
                  <span>{t(`tabs.${tab}`)}</span>
                  <Badge
                    variant={isSelected ? 'secondary' : 'outline'}
                    className="tabular-nums"
                  >
                    {recoveryQuery.isError ? '-' : String(tabCount ?? 0)}
                  </Badge>
                </TabsTrigger>
              );
            })}
          </TabsList>
        </div>

        {FILTER_TABS.map((tab) => (
          <TabsContent key={tab} value={tab} className="accounting-entry-reveal">
            {tab !== activeKind ? null : recoveryQuery.isError ? (
              <Card className="accounting-panel-reveal border-destructive/40 bg-destructive/5 p-5" data-testid="recovery-error-state">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <p className="text-sm text-destructive">{t('errorLoading')}</p>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="min-h-11"
                    onClick={() => void recoveryQuery.refetch()}
                    data-testid="recovery-retry-btn"
                  >
                    {t('retryAction')}
                  </Button>
                </div>
              </Card>
            ) : recoveryQuery.isLoading ? (
              <div className="space-y-3" data-testid="recovery-loading-state" aria-busy="true">
                <Skeleton className="h-24 w-full rounded-lg" />
                <Skeleton className="h-24 w-full rounded-lg" />
                <Skeleton className="h-24 w-full rounded-lg" />
              </div>
            ) : visibleItems.length === 0 ? (
              hasActiveFilters && allItems.length > 0 ? (
                <div className="accounting-panel-reveal space-y-3" data-testid="recovery-empty-filtered">
                  <Empty
                    title={t('emptyFiltered.title')}
                    hint={t('emptyFiltered.description')}
                  />
                  <div className="flex justify-center">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="min-h-11 max-md:min-h-11"
                      onClick={() => {
                        setSearchQuery('');
                        setActiveKind('all');
                      }}
                      data-testid="recovery-clear-filters"
                    >
                      {t('clearFilters')}
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="accounting-panel-reveal">
                  <Empty
                    title={t('empty.title')}
                    hint={t('empty.description', { days: String(days) })}
                  />
                </div>
              )
            ) : (
              <div className="accounting-table-region space-y-3" data-testid="recovery-items-list">
                {visibleItems.map((item) => (
                  <Card
                    key={`${item.kind}-${item.id}-${item.reversalEntryId}`}
                    className="p-4"
                    data-testid={`recovery-item-${item.kind}-${item.id}`}
                  >
                    <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge variant="outline">{kindLabel(item)}</Badge>
                          <span className="font-mono text-sm font-semibold text-foreground">
                            {item.reference || item.id.slice(0, 8)}
                          </span>
                          <span className="text-xs text-muted-foreground">
                            {t('voucherDateLabel', { date: f.date(item.voucherDate) })}
                          </span>
                          <Badge variant="secondary" className="tabular-nums">
                            {t('reversedDateBadge', { date: f.date(item.reversedDate) })}
                          </Badge>
                        </div>

                        {item.partyName && (
                          <p className="text-sm font-medium text-foreground">{item.partyName}</p>
                        )}

                        {item.originalMemo && (
                          <p className="text-xs text-muted-foreground">
                            <span className="font-medium text-foreground">{t('originalMemoLabel')}:</span>{' '}
                            {item.originalMemo}
                          </p>
                        )}

                        {item.reason && (
                          <p className="text-xs text-muted-foreground">
                            <span className="font-medium text-foreground">{t('reasonLabel')}:</span>{' '}
                            {item.reason}
                          </p>
                        )}
                      </div>

                      <div className="flex shrink-0 flex-col items-start gap-2 sm:items-end">
                        <span className="font-mono text-sm font-semibold text-foreground tabular-nums">
                          {formatMoney(item.amount, locale, item.currency)}
                        </span>

                        <div className="flex flex-wrap items-center gap-2">
                          <Link
                            to="/$slug/journal"
                            params={{ slug }}
                            {...(ISO_DATE_RE.test(item.reversedDate)
                              ? { search: { from: item.reversedDate, to: item.reversedDate } }
                              : {})}
                            {...(item.reversalEntryId ? { hash: `entry-${item.reversalEntryId}` } : {})}
                            aria-label={t('inspectLedgerAria', {
                              reference: item.reference || item.id.slice(0, 8),
                            })}
                            className="inline-flex min-h-11 items-center rounded-md border border-border bg-background px-3 py-2 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            data-testid={`recovery-inspect-${item.id}`}
                          >
                            {t('inspectLedgerAction')}
                          </Link>
                          <Button
                            type="button"
                            size="sm"
                            className="min-h-11"
                            onClick={() => handleRecreate(item)}
                            data-testid={`recovery-recreate-${item.id}`}
                          >
                            {copiedId === item.id ? t('recreateCopied') : t('recreateAction')}
                          </Button>
                        </div>
                      </div>
                    </div>
                  </Card>
                ))}
              </div>
            )}
          </TabsContent>
        ))}
      </Tabs>
    </PageCanvas>
  );
}
