// SPDX-License-Identifier: AGPL-3.0-only
// eSign Wave 15 Package BD / Slice 68: Compact Overdue VietQR Deposit & Installment Follow-Up Queue.
// Renders aging bucket filter chips, counterparty rollup strip with 1-click consolidated Zalo copy,
// overdue/due-soon queue table with Zalo & SMS copy actions, and formula-safe CSV export.
import { Link } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type {
  SignInstallmentPortfolioItem,
  SignRadarDepositItem,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@ludy/ui/components/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import {
  buildCounterpartyConsolidatedZaloReminder,
  buildOverdueFollowupCsv,
  buildOverdueFollowupQueue,
  buildSmsPaymentReminderText,
  buildZaloPaymentReminderText,
  downloadOverdueFollowupCsv,
  formatOverdueMoney,
  formatYmdDisplay,
  overdueFollowupCsvFilename,
  type OverdueAgingBucket,
  type OverdueBankProfile,
  type OverdueCurrencyTotal,
  type OverdueFollowupItem,
  type OverdueLocale,
} from '../../lib/sign-overdue-followup.ts';
import { toast } from '../../lib/toast.ts';

type AgingFilter = 'all' | OverdueAgingBucket;

interface SignOverdueFollowupPanelProps {
  slug?: string | undefined;
  installments?: readonly SignInstallmentPortfolioItem[] | null | undefined;
  deposits?: readonly SignRadarDepositItem[] | null | undefined;
  bankProfile?: OverdueBankProfile | null | undefined;
  todayYmd: string;
}

function formatTotalsInline(totals: readonly OverdueCurrencyTotal[], locale: OverdueLocale): string {
  if (totals.length === 0) return formatOverdueMoney('0', 'VND', locale);
  return totals.map((entry) => formatOverdueMoney(entry.decimal, entry.currency, locale)).join(' + ');
}

function agingBadgeVariant(bucket: OverdueAgingBucket): 'destructive' | 'warning' | 'secondary' {
  switch (bucket) {
    case 'overdue_gt_7':
      return 'destructive';
    case 'overdue_1_7':
      return 'warning';
    case 'due_soon_3':
      return 'secondary';
  }
}

async function copyTextSafe(text: string, successMessage: string, errorMessage: string): Promise<void> {
  try {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
      toast(errorMessage, 'error');
      return;
    }
    await navigator.clipboard.writeText(text);
    toast(successMessage, 'success');
  } catch {
    toast(errorMessage, 'error');
  }
}

export function SignOverdueFollowupPanel({
  slug,
  installments,
  deposits,
  bankProfile,
  todayYmd,
}: SignOverdueFollowupPanelProps) {
  const t = useTranslations('sign.overdueReceivables');
  const localeRaw = useLocale();
  const locale: OverdueLocale = localeRaw === 'en' ? 'en' : 'vi';
  const [activeBucket, setActiveBucket] = useState<AgingFilter>('all');

  const queue = useMemo(
    () =>
      buildOverdueFollowupQueue({
        installments,
        deposits,
        todayYmd,
      }),
    [installments, deposits, todayYmd],
  );

  const visibleItems = useMemo<readonly OverdueFollowupItem[]>(() => {
    if (activeBucket === 'all') return queue.items;
    return queue.items.filter((item) => item.bucket === activeBucket);
  }, [queue.items, activeBucket]);

  const bankLinked = Boolean(
    bankProfile && bankProfile.bankName.trim().length > 0 && bankProfile.accountNumber.trim().length > 0,
  );

  if (queue.items.length === 0) {
    return (
      <div
        data-testid="sign-overdue-followup-panel"
        className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card px-3.5 py-2.5"
      >
        <Badge variant="success" data-testid="sign-overdue-empty-badge">
          {t('emptyBadge')}
        </Badge>
        <p className="text-xs text-muted-foreground">{t('emptyHint')}</p>
      </div>
    );
  }

  const bucketOptions: ReadonlyArray<{
    key: OverdueAgingBucket;
    label: string;
    count: number;
    totals: readonly OverdueCurrencyTotal[];
  }> = [
    {
      key: 'overdue_gt_7',
      label: t('bucketOverdueGt7'),
      count: queue.buckets.overdue_gt_7.count,
      totals: queue.buckets.overdue_gt_7.totalsByCurrency,
    },
    {
      key: 'overdue_1_7',
      label: t('bucketOverdue1To7'),
      count: queue.buckets.overdue_1_7.count,
      totals: queue.buckets.overdue_1_7.totalsByCurrency,
    },
    {
      key: 'due_soon_3',
      label: t('bucketDueSoon3'),
      count: queue.buckets.due_soon_3.count,
      totals: queue.buckets.due_soon_3.totalsByCurrency,
    },
  ];

  const handleExportCsv = () => {
    if (visibleItems.length === 0) return;
    const csv = buildOverdueFollowupCsv(visibleItems, locale);
    const filename = overdueFollowupCsvFilename(todayYmd);
    downloadOverdueFollowupCsv(filename, csv);
    toast(t('exportCsvSuccess', { count: String(visibleItems.length) }), 'success');
  };

  return (
    <Card data-testid="sign-overdue-followup-panel" className="min-w-0">
      <CardHeader className="flex flex-col gap-2 pb-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <CardTitle className="text-sm font-semibold">{t('heading')}</CardTitle>
          <Badge variant="destructive" className="tabular-nums">
            {t('queueCountBadge', { count: String(queue.items.length) })}
          </Badge>
          {bankLinked ? <Badge variant="outline">{t('bankConfiguredBadge')}</Badge> : null}
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="max-md:min-h-11 shrink-0 text-xs"
          data-testid="sign-overdue-export-csv-btn"
          disabled={visibleItems.length === 0}
          onClick={handleExportCsv}
        >
          {t('exportCsvButton')}
        </Button>
      </CardHeader>

      <CardContent className="min-w-0 space-y-3">
        <div
          data-testid="sign-overdue-bucket-chips"
          className="flex flex-wrap items-center gap-2"
        >
          <Button
            type="button"
            size="sm"
            variant={activeBucket === 'all' ? 'secondary' : 'outline'}
            className="max-md:min-h-11 h-auto px-3 py-1.5 text-xs"
            data-testid="sign-overdue-bucket-all"
            aria-pressed={activeBucket === 'all'}
            onClick={() => setActiveBucket('all')}
          >
            <span>{t('bucketAll')}</span>
            <span className="ml-1.5 font-mono tabular-nums text-muted-foreground">
              ({String(queue.items.length)})
            </span>
          </Button>

          {bucketOptions.map((option) => {
            const selected = activeBucket === option.key;
            return (
              <Button
                key={option.key}
                type="button"
                size="sm"
                variant={selected ? 'secondary' : 'outline'}
                className="max-md:min-h-11 h-auto flex-wrap gap-x-1.5 px-3 py-1.5 text-xs"
                data-testid={`sign-overdue-bucket-${option.key}`}
                aria-pressed={selected}
                onClick={() => setActiveBucket(selected ? 'all' : option.key)}
              >
                <span className="font-medium">{option.label}</span>
                <span className="tabular-nums text-muted-foreground">
                  {t('bucketItemCount', { count: String(option.count) })}
                </span>
                {option.count > 0 ? (
                  <span className="font-mono font-semibold tabular-nums text-foreground">
                    {formatTotalsInline(option.totals, locale)}
                  </span>
                ) : null}
              </Button>
            );
          })}
        </div>

        {queue.counterparties.length > 0 ? (
          <div data-testid="sign-overdue-counterparty-rollup" className="space-y-1.5">
            <p className="text-xs font-medium text-muted-foreground">
              {t('counterpartyRollupTitle')}
            </p>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {queue.counterparties.map((group) => (
                <div
                  key={group.key}
                  data-testid="sign-overdue-counterparty-card"
                  className="flex min-w-0 items-center justify-between gap-2 rounded-md border border-border bg-muted/20 px-3 py-2"
                >
                  <div className="min-w-0 space-y-0.5">
                    <p className="truncate text-xs font-semibold text-foreground">{group.name}</p>
                    <p className="truncate font-mono text-xs font-medium tabular-nums text-foreground">
                      {formatTotalsInline(group.totalsByCurrency, locale)}
                    </p>
                    <p className="text-xs tabular-nums text-muted-foreground">
                      {t('counterpartyItemCount', { count: String(group.count) })} ·{' '}
                      {group.maxDaysOverdue > 0
                        ? t('counterpartyMaxOverdue', { days: String(group.maxDaysOverdue) })
                        : t('counterpartyDueSoon')}
                    </p>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="max-md:min-h-11 shrink-0 text-xs"
                    aria-label={t('copyZaloConsolidatedLabel', { name: group.name })}
                    onClick={() => {
                      const text = buildCounterpartyConsolidatedZaloReminder(
                        group,
                        bankProfile,
                        locale,
                      );
                      void copyTextSafe(
                        text,
                        t('copyConsolidatedSuccess', { name: group.name }),
                        t('copyError'),
                      );
                    }}
                  >
                    {t('copyZaloConsolidated')}
                  </Button>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        {visibleItems.length === 0 ? (
          <p className="rounded-md border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">
            {t('emptyBucketMessage')}
          </p>
        ) : (
          <div className="min-w-0 overflow-x-auto rounded-md border border-border">
            <Table className="min-w-[680px]">
              <TableHeader>
                <TableRow>
                  <TableHead>{t('colType')}</TableHead>
                  <TableHead>{t('colContractCounterparty')}</TableHead>
                  <TableHead>{t('colAmount')}</TableHead>
                  <TableHead>{t('colAging')}</TableHead>
                  <TableHead>{t('colMemo')}</TableHead>
                  <TableHead className="text-right">{t('colActions')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {visibleItems.map((item) => {
                  const agingLabel =
                    item.daysOverdue > 0
                      ? t('daysOverdueLabel', { days: String(item.daysOverdue) })
                      : item.daysDiff === 0
                        ? t('dueTodayLabel')
                        : t('dueInDaysLabel', { days: String(item.daysUntilDue) });

                  return (
                    <TableRow key={item.id} data-testid={`sign-overdue-row-${item.id}`}>
                      <TableCell data-label={t('colType')}>
                        <Badge variant={item.kind === 'deposit' ? 'outline' : 'secondary'}>
                          {item.kind === 'deposit' ? t('kindDeposit') : t('kindInstallment')}
                        </Badge>
                      </TableCell>
                      <TableCell data-label={t('colContractCounterparty')} className="min-w-0">
                        <div className="min-w-0 space-y-0.5">
                          {slug ? (
                            <Link
                              to="/o/$slug/sign/envelopes/$id"
                              params={{ slug, id: item.envelopeId }}
                              className="inline-flex max-md:min-h-11 items-center break-words text-sm font-medium text-foreground underline-offset-4 hover:underline"
                            >
                              {item.envelopeTitle}
                            </Link>
                          ) : (
                            <p className="break-words text-sm font-medium text-foreground">
                              {item.envelopeTitle}
                            </p>
                          )}
                          <p className="break-words text-xs text-muted-foreground">
                            {item.counterpartyName}
                            {item.kind === 'installment' ? ` · ${item.label}` : ''}
                          </p>
                        </div>
                      </TableCell>
                      <TableCell
                        data-label={t('colAmount')}
                        className="whitespace-nowrap font-mono text-sm font-medium tabular-nums text-foreground"
                      >
                        {formatOverdueMoney(item.amount, item.currency, locale)}
                      </TableCell>
                      <TableCell data-label={t('colAging')}>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant={agingBadgeVariant(item.bucket)} className="tabular-nums">
                            {agingLabel}
                          </Badge>
                          <span className="text-xs tabular-nums text-muted-foreground">
                            {formatYmdDisplay(item.dueDate)}
                          </span>
                        </div>
                      </TableCell>
                      <TableCell data-label={t('colMemo')} className="min-w-0">
                        <div className="min-w-0 space-y-0.5">
                          <p className="font-mono text-xs text-foreground">
                            {item.paymentCode || '-'}
                          </p>
                          <p className="text-xs tabular-nums text-muted-foreground">
                            {t('reminderCount', { count: String(item.reminderCount) })}
                          </p>
                        </div>
                      </TableCell>
                      <TableCell data-label={t('colActions')} className="text-right">
                        <div className="flex flex-wrap justify-end gap-1.5">
                          <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            className="max-md:min-h-11 text-xs"
                            data-testid={`sign-overdue-copy-zalo-${item.id}`}
                            aria-label={t('copyZaloRowLabel', {
                              title:
                                item.kind === 'installment'
                                  ? `${item.envelopeTitle} (${item.label})`
                                  : item.envelopeTitle,
                            })}
                            onClick={() => {
                              const text = buildZaloPaymentReminderText(item, bankProfile, locale);
                              void copyTextSafe(text, t('copyZaloSuccess'), t('copyError'));
                            }}
                          >
                            {t('copyZaloButton')}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="max-md:min-h-11 text-xs"
                            data-testid={`sign-overdue-copy-sms-${item.id}`}
                            aria-label={t('copySmsRowLabel', {
                              title:
                                item.kind === 'installment'
                                  ? `${item.envelopeTitle} (${item.label})`
                                  : item.envelopeTitle,
                            })}
                            onClick={() => {
                              const text = buildSmsPaymentReminderText(item, bankProfile, locale);
                              void copyTextSafe(text, t('copySmsSuccess'), t('copyError'));
                            }}
                          >
                            {t('copySmsButton')}
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
