// SPDX-License-Identifier: AGPL-3.0-only
// Reversed & Voided Voucher Recovery Hub (/o/$slug/accounting/recovery, Wave 70c, Refs #8127):
// Lists voided purchase/sales documents and reversed cash/bank/journal vouchers within 1-365 days,
// with safe 1-click "Recreate as new draft" preserving 100% ledger immutability and human approval.
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type {
  LyActionDraftContract,
  VoucherRecoveryFilterKind,
  VoucherRecoveryItem,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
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

const DAY_WINDOW_OPTIONS = [30, 90, 180, 365] as const;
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
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const queryInput = entity.legalEntityId
    ? { days, kind: 'all' as const, legalEntityId: entity.legalEntityId }
    : { days, kind: 'all' as const };

  const recoveryQuery = useQuery({
    ...orpc.financeRecovery.voidedList.queryOptions({ input: queryInput }),
    enabled: entity.ready,
  });

  const data = recoveryQuery.data;
  const counts = data?.counts;

  const visibleItems = useMemo(() => {
    const items = data?.items ?? [];
    if (activeKind === 'all') return items;
    return items.filter((item) => item.kind === activeKind);
  }, [data?.items, activeKind]);

  const handleRecreate = (item: VoucherRecoveryItem) => {
    if (item.kind === 'cash_voucher') {
      const note = t('prefillNote', {
        reference: item.reference,
        date: f.date(item.reversedDate),
      });
      saveLyVoucherPrefill(slug, buildCashVoucherRecoveryDraft(item), note);
      void navigate({ to: '/o/$slug/vouchers', params: { slug } });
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
        void navigate({ to: '/o/$slug/sales-invoices', params: { slug } });
        return;
      }
      void navigate({ to: '/o/$slug/documents', params: { slug } });
      return;
    }

    void navigate({ to: '/o/$slug/journal', params: { slug } });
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
            <Link
              to="/o/$slug/accounting"
              params={{ slug }}
              className="inline-flex min-h-11 items-center rounded-md border border-border bg-background px-3 py-2 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="recovery-back-workbench"
            >
              {t('backToWorkbench')}
            </Link>
          </div>
        }
      />

      <Card className="mb-4 border-border bg-muted/30 p-3.5" data-testid="recovery-immutability-notice">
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

      <Tabs
        className="gap-4"
        value={activeKind}
        onValueChange={(value) => setActiveKind(value as VoucherRecoveryFilterKind)}
      >
        <div className="-mb-1 overflow-x-auto pb-1">
          <TabsList
            variant="line"
            aria-label={t('tabsAria')}
            className="w-max min-w-full justify-start border-b"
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
                  className="flex-none min-h-11 px-3"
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
          <TabsContent key={tab} value={tab}>
            {tab !== activeKind ? null : recoveryQuery.isError ? (
              <Card className="border-destructive/40 bg-destructive/5 p-5" data-testid="recovery-error-state">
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
              <div className="space-y-3" data-testid="recovery-loading-state">
                <Skeleton className="h-24 w-full rounded-lg" />
                <Skeleton className="h-24 w-full rounded-lg" />
                <Skeleton className="h-24 w-full rounded-lg" />
              </div>
            ) : visibleItems.length === 0 ? (
              <Empty
                title={t('empty.title')}
                hint={t('empty.description', { days: String(days) })}
              />
            ) : (
              <div className="space-y-3" data-testid="recovery-items-list">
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
                            to="/o/$slug/journal"
                            params={{ slug }}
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
