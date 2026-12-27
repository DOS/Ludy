// SPDX-License-Identifier: AGPL-3.0-only
// eSign Wave 6 Package S / Slice 36 (#7881): Standalone Portfolio VietQR Receivables Panel.
// Shows cross-contract installment KPIs (Decimal VND), bucket filters, search,
// 1-click formula-safe accountant CSV export, and human-approved batch payment reminders (max 20/click).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useMemo, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type {
  SignDepositProfileContract,
  SignInstallmentPortfolioBucketFilter,
  SignInstallmentPortfolioItem,
  SignInstallmentPortfolioListResult,
  SignInstallmentPortfolioQuarter,
  SignInstallmentReminderChannel,
  SignInstallmentRowBucket,
  SignObligationRenewalListItem,
  SignRadarDepositItem,
  SignRenewalBriefResult,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { FormDialog } from '../form-dialog.tsx';
import { Empty, ErrorText, TableSkeleton } from '../ui.tsx';
import { SignOverdueFollowupPanel } from './sign-overdue-followup-panel.tsx';
import { SignRenewalCalendar, type SignRenewalCalendarVy } from './sign-renewal-calendar.tsx';
import {
  loadPendingCalendarInstallments,
  RENEWAL_CALENDAR_SOURCE_LIMIT,
  resolveRenewalCalendarLoadState,
} from '../../lib/sign-renewal-calendar.ts';
import { useAiAvailability } from '../../lib/ai-availability.ts';
import { errorMessage, queryClient } from '../../lib/api.ts';
import { signApi } from '../../lib/sign-api.ts';
import {
  buildSignReceivablesCsv,
  downloadSignReceivablesCsv,
  signReceivablesCsvFilename,
} from '../../lib/sign-receivables-csv.ts';
import {
  buildQuarterlyReceivablesPrintHtml,
  buildQuarterlyReceivablesWorkbook,
  downloadQuarterlyReceivablesWorkbook,
  openQuarterlyReceivablesPrintWindow,
  quarterlyReceivablesWorkbookFilename,
  type QuarterlyReceivablesExportInput,
} from '../../lib/sign-receivables-quarterly-export.ts';
import { toast } from '../../lib/toast.ts';

export const SIGN_RECEIVABLES_BATCH_REMIND_MAX = 20;

export type ReceivablesFilterPill = 'all' | 'overdue' | 'due_soon' | 'pending' | 'paid';
type ReceivablesQuarterFilter = 'all' | SignInstallmentPortfolioQuarter;

const QUARTER_OPTIONS: readonly ReceivablesQuarterFilter[] = ['all', 'Q1', 'Q2', 'Q3', 'Q4'];

function currentVnYear(): number {
  return new Date(Date.now() + 7 * 60 * 60 * 1000).getUTCFullYear();
}

function currentVnTodayYmd(): string {
  const vn = new Date(Date.now() + 7 * 60 * 60 * 1000);
  const y = String(vn.getUTCFullYear()).padStart(4, '0');
  const m = String(vn.getUTCMonth() + 1).padStart(2, '0');
  const d = String(vn.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function buildYearOptions(anchorYear: number): number[] {
  return [anchorYear + 1, anchorYear, anchorYear - 1, anchorYear - 2, anchorYear - 3];
}

export interface BatchRemindOutcomeItem {
  id: string;
  envelopeTitle: string;
  label: string;
  ok: boolean;
  error?: string | undefined;
}

export function formatReceivableVnd(rawAmount: string, locale: string): string {
  try {
    const d = new Decimal(rawAmount).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
    const fixed = d.toFixed(0);
    const sep = locale === 'en' ? ',' : '.';
    const grouped = fixed.replace(/\B(?=(\d{3})+(?!\d))/g, sep);
    return `${grouped} VND`;
  } catch {
    return `${rawAmount} VND`;
  }
}

export function capBatchReminderIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= SIGN_RECEIVABLES_BATCH_REMIND_MAX) break;
  }
  return out;
}

function bucketBadgeVariant(
  bucket: SignInstallmentRowBucket,
): 'destructive' | 'warning' | 'secondary' | 'success' | 'outline' {
  switch (bucket) {
    case 'overdue':
      return 'destructive';
    case 'due_soon':
      return 'warning';
    case 'pending':
      return 'secondary';
    case 'paid':
      return 'success';
    case 'waived':
      return 'outline';
  }
}

export interface SignReceivablesPanelViewProps {
  slug?: string | undefined;
  canWriteSign?: boolean | undefined;
  data?: SignInstallmentPortfolioListResult | undefined;
  isLoading: boolean;
  isError: boolean;
  errorText?: string | undefined;
  bucketFilter: ReceivablesFilterPill;
  onBucketFilterChange: (next: ReceivablesFilterPill) => void;
  quarterFilter?: ReceivablesQuarterFilter | undefined;
  onQuarterFilterChange?: ((next: ReceivablesQuarterFilter) => void) | undefined;
  yearFilter?: number | undefined;
  onYearFilterChange?: ((next: number) => void) | undefined;
  yearOptions?: readonly number[] | undefined;
  search: string;
  onSearchChange: (next: string) => void;
  selectedIds: readonly string[];
  onToggleRow: (id: string, checked: boolean) => void;
  onToggleSelectAllVisible: (checked: boolean) => void;
  onExportCsv: () => void;
  onExportXlsx?: (() => void) | undefined;
  onPrintSummary?: (() => void) | undefined;
  onOpenBatchRemind: () => void;
  batchDialogOpen: boolean;
  batchChannel: SignInstallmentReminderChannel;
  onBatchChannelChange: (next: SignInstallmentReminderChannel) => void;
  batchSending: boolean;
  batchOutcomes: readonly BatchRemindOutcomeItem[] | null;
  onCloseBatchDialog: () => void;
  onSubmitBatchRemind: (event: FormEvent<HTMLFormElement>) => void;
  radarDeposits?: readonly SignRadarDepositItem[] | undefined;
  depositProfile?: SignDepositProfileContract | null | undefined;
  /** Slice 72 (#8326): renewal envelopes for the renewal and recurring fee calendar. */
  renewals?: readonly SignObligationRenewalListItem[] | undefined;
  renewalsLoading?: boolean | undefined;
  renewalsError?: boolean | undefined;
  /**
   * Unfiltered open installments for the calendar, so the bucket, quarter and search filters of the table do not hide
   * upcoming payments from it. Left out, the calendar uses the table rows.
   */
  calendarInstallments?: readonly SignInstallmentPortfolioItem[] | undefined;
  calendarLoading?: boolean | undefined;
  calendarError?: boolean | undefined;
  /**
   * A calendar loader hit its 100-row limit. Left out with the table rows as the source, it is worked out from
   * `data.totalMatched`.
   */
  calendarTruncated?: boolean | undefined;
  /** The optional Vy plan summary; left out, the calendar shows no AI control. */
  renewalVy?: SignRenewalCalendarVy | undefined;
  canCreateFollowupFor?: ((item: SignObligationRenewalListItem['envelope']) => boolean) | undefined;
  onOpenRenewalFollowup?: ((entry: SignObligationRenewalListItem) => void) | undefined;
  onOpenRenewalAddendum?: ((entry: SignObligationRenewalListItem) => void) | undefined;
}

export function SignReceivablesPanelView({
  slug,
  canWriteSign = true,
  data,
  isLoading,
  isError,
  errorText,
  bucketFilter,
  onBucketFilterChange,
  quarterFilter = 'all',
  onQuarterFilterChange,
  yearFilter,
  onYearFilterChange,
  yearOptions,
  search,
  onSearchChange,
  selectedIds,
  onToggleRow,
  onToggleSelectAllVisible,
  onExportCsv,
  onExportXlsx,
  onPrintSummary,
  onOpenBatchRemind,
  batchDialogOpen,
  batchChannel,
  onBatchChannelChange,
  batchSending,
  batchOutcomes,
  onCloseBatchDialog,
  onSubmitBatchRemind,
  radarDeposits,
  depositProfile,
  renewals,
  renewalsLoading = false,
  renewalsError = false,
  calendarInstallments,
  calendarLoading = false,
  calendarError = false,
  calendarTruncated,
  renewalVy,
  canCreateFollowupFor,
  onOpenRenewalFollowup,
  onOpenRenewalAddendum,
}: SignReceivablesPanelViewProps) {
  const t = useTranslations('sign.receivables');
  const locale = useLocale();

  const items = data?.items ?? [];
  const calendarOwnSource = calendarInstallments !== undefined || calendarLoading || calendarError;
  const calendarIsTruncated =
    calendarTruncated ?? (!calendarOwnSource && data !== undefined && data.totalMatched > items.length);
  // #8400: an installment failure degrades the calendar to renewals and deposits with a note, like a renewals
  // failure does; only when neither source loaded is it a full error.
  const calendarLoadState = resolveRenewalCalendarLoadState({
    installmentsError: calendarOwnSource ? calendarError : isError,
    renewalsError,
    renewalsAvailable: renewals != null || radarDeposits != null,
  });
  const summary = data?.summary;
  const contractSummary = data?.contractSummary;
  const resolvedYear = yearFilter ?? currentVnYear();
  const resolvedYearOptions = yearOptions ?? buildYearOptions(resolvedYear);
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const isRemindableRow = (item: SignInstallmentPortfolioItem): boolean =>
    item.status === 'pending' &&
    item.envelopeStatus !== 'voided' &&
    item.envelopeStatus !== 'declined' &&
    item.envelopeStatus !== 'expired';
  const unpaidVisible = useMemo(() => items.filter(isRemindableRow), [items]);
  const selectedItems = useMemo(
    () => items.filter((item) => isRemindableRow(item) && selectedSet.has(item.id)),
    [items, selectedSet],
  );
  const selectableCap = Math.min(unpaidVisible.length, SIGN_RECEIVABLES_BATCH_REMIND_MAX);
  const allVisibleSelected =
    selectableCap > 0 && selectedItems.length >= selectableCap;

  const filterPills: ReadonlyArray<{ key: ReceivablesFilterPill; label: string }> = [
    { key: 'all', label: t('filterAll') },
    { key: 'overdue', label: t('filterOverdue') },
    { key: 'due_soon', label: t('filterDueSoon') },
    { key: 'pending', label: t('filterPending') },
    { key: 'paid', label: t('filterPaid') },
  ];

  const bucketLabels: Record<SignInstallmentRowBucket, string> = {
    overdue: t('bucketOverdue'),
    due_soon: t('bucketDueSoon'),
    pending: t('bucketPending'),
    paid: t('bucketPaid'),
    waived: t('bucketWaived'),
  };

  const batchTotalAmount = useMemo(() => {
    let acc = new Decimal(0);
    for (const item of selectedItems) {
      acc = acc.plus(new Decimal(item.amount));
    }
    return acc.toFixed(0);
  }, [selectedItems]);

  const missingEmailCount = useMemo(
    () => selectedItems.filter((item) => !item.signerEmail).length,
    [selectedItems],
  );

  return (
    <div data-testid="sign-receivables-panel" className="min-w-0 space-y-4">
      <div
        data-testid="sign-receivables-kpi-strip"
        className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4"
      >
        <div
          data-testid="sign-receivables-kpi-overdue"
          className="min-w-0 rounded-lg border border-border bg-card p-3.5"
        >
          <p className="text-xs font-medium text-muted-foreground">{t('kpiOverdue')}</p>
          <p className="mt-1 truncate font-mono text-base font-semibold tabular-nums text-destructive">
            {formatReceivableVnd(summary?.overdueTotal ?? '0', locale)}
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t('kpiCount', { count: String(summary?.overdueCount ?? 0) })}
          </p>
        </div>

        <div
          data-testid="sign-receivables-kpi-due-soon"
          className="min-w-0 rounded-lg border border-border bg-card p-3.5"
        >
          <p className="text-xs font-medium text-muted-foreground">{t('kpiDueSoon')}</p>
          <p className="mt-1 truncate font-mono text-base font-semibold tabular-nums text-foreground">
            {formatReceivableVnd(summary?.dueSoonTotal ?? '0', locale)}
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t('kpiCount', { count: String(summary?.dueSoonCount ?? 0) })}
          </p>
        </div>

        <div
          data-testid="sign-receivables-kpi-pending"
          className="min-w-0 rounded-lg border border-border bg-card p-3.5"
        >
          <p className="text-xs font-medium text-muted-foreground">{t('kpiPending')}</p>
          <p className="mt-1 truncate font-mono text-base font-semibold tabular-nums text-foreground">
            {formatReceivableVnd(summary?.pendingTotal ?? '0', locale)}
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t('kpiCount', { count: String(summary?.pendingCount ?? 0) })}
          </p>
        </div>

        <div
          data-testid="sign-receivables-kpi-paid"
          className="min-w-0 rounded-lg border border-border bg-card p-3.5"
        >
          <p className="text-xs font-medium text-muted-foreground">{t('kpiPaid')}</p>
          <p className="mt-1 truncate font-mono text-base font-semibold tabular-nums text-foreground">
            {formatReceivableVnd(summary?.paidTotal ?? '0', locale)}
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t('kpiCount', { count: String(summary?.paidCount ?? 0) })}
          </p>
        </div>
      </div>

      {contractSummary ? (
        <div
          data-testid="sign-receivables-contract-summary"
          className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border border-border bg-muted/30 px-3.5 py-2 text-xs text-muted-foreground"
        >
          <span className="font-medium text-foreground">
            {quarterFilter === 'all'
              ? t('periodAll')
              : t('periodQuarterYear', { quarter: quarterFilter, year: String(resolvedYear) })}
          </span>
          <span className="tabular-nums">
            {t('contractSummaryDistinct', { count: String(contractSummary.distinctContracts) })}
          </span>
          <span className="tabular-nums">
            {t('contractSummarySigned', { count: String(contractSummary.signedContracts) })}
          </span>
          <span className="font-mono font-medium tabular-nums text-foreground">
            {t('contractSummaryTotalValue', {
              total: formatReceivableVnd(contractSummary.totalContractValueVnd, locale),
            })}
          </span>
        </div>
      ) : null}

      {!isLoading && !isError ? (
        <SignOverdueFollowupPanel
          slug={slug}
          installments={items}
          deposits={radarDeposits}
          bankProfile={depositProfile}
          todayYmd={data?.todayYmd ?? currentVnTodayYmd()}
        />
      ) : null}

      <SignRenewalCalendar
        slug={slug}
        renewals={renewals}
        deposits={radarDeposits}
        installments={calendarOwnSource ? (calendarInstallments ?? []) : items}
        bankProfile={depositProfile}
        todayYmd={data?.todayYmd ?? currentVnTodayYmd()}
        isLoading={(calendarOwnSource ? calendarLoading : isLoading) || renewalsLoading}
        isError={calendarLoadState.isError}
        renewalsError={renewalsError}
        installmentsError={calendarLoadState.isError ? false : calendarLoadState.installmentsMissing}
        truncated={calendarIsTruncated}
        vy={renewalVy}
        canCreateFollowupFor={canCreateFollowupFor}
        onRenew={canWriteSign ? onOpenRenewalFollowup : undefined}
        onAddendum={canWriteSign ? onOpenRenewalAddendum : undefined}
      />

      <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <div data-testid="sign-receivables-filters" className="flex flex-wrap items-center gap-1.5">
            {filterPills.map((pill) => (
              <Button
                key={pill.key}
                type="button"
                size="sm"
                variant={bucketFilter === pill.key ? 'secondary' : 'ghost'}
                className="min-h-11 px-3 text-xs"
                data-testid={`sign-receivables-filter-${pill.key}`}
                aria-pressed={bucketFilter === pill.key}
                onClick={() => onBucketFilterChange(pill.key)}
              >
                {pill.label}
              </Button>
            ))}
          </div>

          <div className="flex items-center gap-1.5">
            <NativeSelect
              size="sm"
              value={quarterFilter}
              aria-label={t('quarterLabel')}
              data-testid="sign-receivables-quarter-select"
              className="max-md:min-h-11 min-h-11 text-xs"
              onChange={(event) => {
                const val = event.target.value as ReceivablesQuarterFilter;
                if (QUARTER_OPTIONS.includes(val)) {
                  onQuarterFilterChange?.(val);
                }
              }}
            >
              <NativeSelectOption value="all">{t('quarterAll')}</NativeSelectOption>
              <NativeSelectOption value="Q1">{t('quarterQ1')}</NativeSelectOption>
              <NativeSelectOption value="Q2">{t('quarterQ2')}</NativeSelectOption>
              <NativeSelectOption value="Q3">{t('quarterQ3')}</NativeSelectOption>
              <NativeSelectOption value="Q4">{t('quarterQ4')}</NativeSelectOption>
            </NativeSelect>

            <NativeSelect
              size="sm"
              value={String(resolvedYear)}
              aria-label={t('yearLabel')}
              data-testid="sign-receivables-year-select"
              className="max-md:min-h-11 min-h-11 text-xs tabular-nums"
              disabled={quarterFilter === 'all'}
              onChange={(event) => {
                const parsed = Number(event.target.value);
                if (Number.isInteger(parsed) && parsed >= 2020 && parsed <= 2100) {
                  onYearFilterChange?.(parsed);
                }
              }}
            >
              {resolvedYearOptions.map((yr) => (
                <NativeSelectOption key={yr} value={String(yr)}>
                  {String(yr)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        </div>

        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Input
            type="search"
            value={search}
            onChange={(event) => onSearchChange(event.target.value)}
            placeholder={t('searchPlaceholder')}
            aria-label={t('searchPlaceholder')}
            data-testid="sign-receivables-search-input"
            className="min-h-11 w-full min-w-0 sm:w-56"
          />

          {canWriteSign ? (
            <Button
              type="button"
              variant="secondary"
              className="min-h-11 text-xs"
              data-testid="sign-receivables-batch-remind-btn"
              disabled={selectedItems.length === 0}
              onClick={onOpenBatchRemind}
            >
              {t('batchRemindButton', { count: String(selectedItems.length) })}
            </Button>
          ) : null}

          <Button
            type="button"
            variant="outline"
            className="max-md:min-h-11 min-h-11 text-xs"
            data-testid="sign-receivables-export-xlsx-btn"
            disabled={isLoading || items.length === 0}
            onClick={onExportXlsx}
          >
            {t('exportXlsxButton')}
          </Button>

          <Button
            type="button"
            variant="outline"
            className="max-md:min-h-11 min-h-11 text-xs"
            data-testid="sign-receivables-print-pdf-btn"
            disabled={isLoading || items.length === 0}
            onClick={onPrintSummary}
          >
            {t('printPdfButton')}
          </Button>

          <Button
            type="button"
            variant="outline"
            className="min-h-11 text-xs"
            data-testid="sign-receivables-export-csv-btn"
            disabled={isLoading || items.length === 0}
            onClick={onExportCsv}
          >
            {t('exportCsvButton')}
          </Button>
        </div>
      </div>

      {selectedItems.length >= SIGN_RECEIVABLES_BATCH_REMIND_MAX ? (
        <Alert data-testid="sign-receivables-batch-cap-notice">
          <AlertDescription className="text-xs">
            {t('batchCapNotice', { max: String(SIGN_RECEIVABLES_BATCH_REMIND_MAX) })}
          </AlertDescription>
        </Alert>
      ) : null}

      {batchOutcomes && batchOutcomes.length > 0 ? (
        <Alert data-testid="sign-receivables-batch-summary">
          <AlertDescription className="space-y-1.5 text-xs">
            <p className="font-medium text-foreground">
              {t('batchSummaryHeading', {
                succeeded: String(batchOutcomes.filter((o) => o.ok).length),
                failed: String(batchOutcomes.filter((o) => !o.ok).length),
              })}
            </p>
            <ul className="space-y-0.5 text-muted-foreground">
              {batchOutcomes.map((outcome) => (
                <li key={outcome.id} className="break-words">
                  {outcome.ok
                    ? t('batchSummaryRowOk', { title: outcome.envelopeTitle, label: outcome.label })
                    : t('batchSummaryRowFail', {
                        title: outcome.envelopeTitle,
                        label: outcome.label,
                        reason: outcome.error ?? t('batchSummaryUnknownError'),
                      })}
                </li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      ) : null}

      {isLoading ? (
        <TableSkeleton columns={6} rows={4} />
      ) : isError ? (
        <ErrorText>{errorText ?? t('loadError')}</ErrorText>
      ) : items.length === 0 ? (
        <Empty
          title={bucketFilter === 'all' && !search.trim() ? t('emptyTitle') : t('emptyFilteredTitle')}
          hint={bucketFilter === 'all' && !search.trim() ? t('emptyHint') : t('emptyFilteredHint')}
        />
      ) : (
        <div className="min-w-0 overflow-x-auto rounded-lg border border-border bg-card">
          <Table className="min-w-[640px]">
            <TableHeader>
              <TableRow>
                <TableHead className="w-12">
                  {canWriteSign ? (
                    <div className="flex min-h-11 items-center justify-center">
                      <Checkbox
                        checked={allVisibleSelected}
                        disabled={unpaidVisible.length === 0}
                        aria-label={t('selectAllLabel')}
                        data-testid="sign-receivables-select-all"
                        onCheckedChange={(checked) => onToggleSelectAllVisible(Boolean(checked))}
                      />
                    </div>
                  ) : null}
                </TableHead>
                <TableHead>{t('colContract')}</TableHead>
                <TableHead>{t('colInstallment')}</TableHead>
                <TableHead>{t('colAmount')}</TableHead>
                <TableHead>{t('colDueAndStatus')}</TableHead>
                <TableHead>{t('colReminders')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((item) => {
                const isRemindable = isRemindableRow(item);
                const isChecked = selectedSet.has(item.id);
                const atCap = !isChecked && selectedItems.length >= SIGN_RECEIVABLES_BATCH_REMIND_MAX;
                return (
                  <TableRow key={item.id} data-testid={`sign-receivables-row-${item.id}`}>
                    <TableCell data-label={t('colSelect')}>
                      {canWriteSign && isRemindable ? (
                        <div className="flex min-h-11 items-center justify-center">
                          <Checkbox
                            checked={isChecked}
                            disabled={atCap}
                            aria-label={t('selectRowLabel', {
                              title: item.envelopeTitle,
                              label: item.label,
                            })}
                            data-testid={`sign-receivables-checkbox-${item.id}`}
                            onCheckedChange={(checked) => onToggleRow(item.id, Boolean(checked))}
                          />
                        </div>
                      ) : (
                        <span className="text-xs text-muted-foreground">-</span>
                      )}
                    </TableCell>
                    <TableCell data-label={t('colContract')} className="min-w-0">
                      <div className="min-w-0 space-y-0.5">
                        {slug ? (
                          <Link
                            to="/$slug/sign/envelopes/$id"
                            params={{ slug, id: item.envelopeId }}
                            className="inline-flex min-h-11 items-center break-words text-sm font-medium text-foreground underline-offset-4 hover:underline"
                          >
                            {item.envelopeTitle}
                          </Link>
                        ) : (
                          <p className="break-words text-sm font-medium text-foreground">{item.envelopeTitle}</p>
                        )}
                        {item.signerName ? (
                          <p className="break-words text-xs text-muted-foreground">
                            {item.signerName}
                            {item.signerEmail ? ` (${item.signerEmail})` : ''}
                          </p>
                        ) : null}
                      </div>
                    </TableCell>
                    <TableCell data-label={t('colInstallment')} className="min-w-0">
                      <div className="min-w-0 space-y-0.5">
                        <p className="break-words text-sm text-foreground">
                          #{String(item.seq)} - {item.label}
                        </p>
                        <p className="font-mono text-xs text-muted-foreground">{item.paymentCode}</p>
                      </div>
                    </TableCell>
                    <TableCell
                      data-label={t('colAmount')}
                      className="whitespace-nowrap font-mono text-sm font-medium tabular-nums text-foreground"
                    >
                      {formatReceivableVnd(item.amount, locale)}
                    </TableCell>
                    <TableCell data-label={t('colDueAndStatus')}>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant={bucketBadgeVariant(item.bucket)}>{bucketLabels[item.bucket]}</Badge>
                        <span className="text-xs tabular-nums text-muted-foreground">
                          {item.dueDate ?? t('noDueDate')}
                        </span>
                      </div>
                    </TableCell>
                    <TableCell data-label={t('colReminders')} className="text-xs tabular-nums text-muted-foreground">
                      {t('reminderCountLabel', { count: String(item.reminderCount) })}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}

      {batchDialogOpen ? (
        <FormDialog
          title={t('batchDialogTitle', { count: String(selectedItems.length) })}
          description={t('batchDialogDescription', {
            count: String(selectedItems.length),
            total: formatReceivableVnd(batchTotalAmount, locale),
          })}
          testId="sign-receivables-batch-remind-dialog"
          submitTestId="sign-receivables-batch-remind-submit"
          busy={batchSending}
          submitLabel={batchSending ? t('batchDialogSending') : t('batchDialogSubmit')}
          submitDisabled={selectedItems.length === 0 || batchSending}
          onClose={onCloseBatchDialog}
          onSubmit={onSubmitBatchRemind}
        >
          <div className="space-y-3">
            <div className="space-y-1.5">
              <p className="text-xs font-medium text-foreground">{t('batchChannelLabel')}</p>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant={batchChannel === 'email' ? 'secondary' : 'outline'}
                  className="min-h-11 px-3 text-xs"
                  data-testid="sign-receivables-channel-email"
                  aria-pressed={batchChannel === 'email'}
                  onClick={() => onBatchChannelChange('email')}
                >
                  {t('channelEmail')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={batchChannel === 'zalo_oa' ? 'secondary' : 'outline'}
                  className="min-h-11 px-3 text-xs"
                  data-testid="sign-receivables-channel-zalo"
                  aria-pressed={batchChannel === 'zalo_oa'}
                  onClick={() => onBatchChannelChange('zalo_oa')}
                >
                  {t('channelZaloOa')}
                </Button>
              </div>
            </div>

            {batchChannel === 'email' && missingEmailCount > 0 ? (
              <Alert>
                <AlertDescription className="text-xs">
                  {t('batchMissingEmailWarning', { count: String(missingEmailCount) })}
                </AlertDescription>
              </Alert>
            ) : null}

            <div className="max-h-56 space-y-1.5 overflow-y-auto rounded-md border border-border bg-muted/30 p-2.5">
              {selectedItems.map((item) => (
                <div
                  key={item.id}
                  className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-1.5 text-xs last:border-b-0 last:pb-0"
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium text-foreground">{item.envelopeTitle}</p>
                    <p className="truncate text-muted-foreground">
                      #{String(item.seq)} - {item.label}
                      {item.signerName ? ` (${item.signerName})` : ''}
                    </p>
                  </div>
                  <span className="shrink-0 font-mono font-medium tabular-nums text-foreground">
                    {formatReceivableVnd(item.amount, locale)}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </FormDialog>
      ) : null}
    </div>
  );
}

export interface SignReceivablesPanelProps {
  slug?: string | undefined;
  canWriteSign?: boolean | undefined;
  canCreateFollowupFor?: ((item: SignObligationRenewalListItem['envelope']) => boolean) | undefined;
  onOpenRenewalFollowup?: ((entry: SignObligationRenewalListItem) => void) | undefined;
  onOpenRenewalAddendum?: ((entry: SignObligationRenewalListItem) => void) | undefined;
}

export function SignReceivablesPanel({
  slug,
  canWriteSign = true,
  canCreateFollowupFor,
  onOpenRenewalFollowup,
  onOpenRenewalAddendum,
}: SignReceivablesPanelProps) {
  const t = useTranslations('sign.receivables');
  const locale = useLocale();
  const [bucketFilter, setBucketFilter] = useState<ReceivablesFilterPill>('all');
  const [quarterFilter, setQuarterFilter] = useState<ReceivablesQuarterFilter>('all');
  const [yearFilter, setYearFilter] = useState<number>(() => currentVnYear());
  const [search, setSearch] = useState('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [batchDialogOpen, setBatchDialogOpen] = useState(false);
  const [batchChannel, setBatchChannel] = useState<SignInstallmentReminderChannel>('email');
  const [batchSending, setBatchSending] = useState(false);
  const [batchOutcomes, setBatchOutcomes] = useState<BatchRemindOutcomeItem[] | null>(null);

  const trimmedSearch = search.trim();
  const queryBucket: SignInstallmentPortfolioBucketFilter = bucketFilter;
  const activeQuarter: SignInstallmentPortfolioQuarter | undefined =
    quarterFilter === 'all' ? undefined : quarterFilter;
  const activeYear: number | undefined = activeQuarter ? yearFilter : undefined;
  const yearOptions = useMemo(() => buildYearOptions(currentVnYear()), []);

  const portfolioQuery = useQuery({
    queryKey: [
      'sign',
      'receivables',
      slug ?? '',
      queryBucket,
      activeQuarter ?? 'all',
      activeYear ?? null,
      trimmedSearch,
    ],
    queryFn: () =>
      signApi.listPortfolioInstallments({
        bucket: queryBucket,
        ...(activeQuarter ? { quarter: activeQuarter, year: yearFilter } : {}),
        ...(trimmedSearch.length > 0 ? { search: trimmedSearch } : {}),
        limit: 100,
      }),
  });

  const renewalsSupported = typeof signApi.listRenewalEnvelopes === 'function';
  const depositProfileSupported = typeof signApi.getDepositProfile === 'function';

  const renewalsQuery = useQuery({
    queryKey: ['sign', 'receivables', 'radar-deposits', slug ?? ''],
    queryFn: () => signApi.listRenewalEnvelopes({ limit: 100 }),
    enabled: renewalsSupported,
    retry: false,
  });

  const depositProfileQuery = useQuery({
    queryKey: ['sign', 'receivables', 'deposit-profile', slug ?? ''],
    queryFn: () => signApi.getDepositProfile(),
    enabled: depositProfileSupported,
    retry: false,
  });

  const items: readonly SignInstallmentPortfolioItem[] = portfolioQuery.data?.items ?? [];

  // Slice 72 (#8326): the calendar reads the unfiltered list. #8400: it asks only for the buckets still to collect
  // (overdue, due soon, pending), one page each, so paid and waived rows never use up the 100-row cap.
  const calendarQuery = useQuery({
    queryKey: ['sign', 'receivables', slug ?? '', 'calendar-pending'],
    queryFn: () =>
      loadPendingCalendarInstallments((bucket) =>
        signApi.listPortfolioInstallments({ bucket, limit: RENEWAL_CALENDAR_SOURCE_LIMIT }),
      ),
  });

  const calendarData = calendarQuery.data;
  const renewalItems = renewalsQuery.data?.items;
  const calendarTruncated =
    (calendarData !== undefined && calendarData.truncated) ||
    (renewalItems !== undefined && renewalItems.length >= RENEWAL_CALENDAR_SOURCE_LIMIT);

  // The Vy summary spends AI budget, so it follows the same rule as the renewal radar (`canAskVy = canWriteSign`):
  // viewers read the calendar but get no Vy control. Results are kept per org it was asked for, so a summary (or a
  // late reply) from one business never shows on, or replaces, another's; a request in flight for one org never
  // blocks a request for another.
  const aiAvailability = useAiAvailability('sign');
  const [renewalBriefs, setRenewalBriefs] = useState<Readonly<Record<string, SignRenewalBriefResult>>>({});
  const renewalBriefSupported = typeof signApi.getRenewalBrief === 'function';
  const orgKey = slug ?? '';
  const renewalBriefMutation = useMutation({
    mutationFn: (vars: { language: 'vi' | 'en'; slug: string }) =>
      signApi.getRenewalBrief({ language: vars.language }),
    onSuccess: (res, vars) => setRenewalBriefs((prev) => ({ ...prev, [vars.slug]: res })),
    onError: (err) => toast(errorMessage(err), 'error'),
  });
  const renewalBriefPendingHere =
    renewalBriefMutation.isPending && renewalBriefMutation.variables?.slug === orgKey;
  const renewalVy: SignRenewalCalendarVy | undefined =
    renewalBriefSupported && canWriteSign
      ? {
          aiStatus: aiAvailability.status,
          pending: renewalBriefPendingHere,
          result: renewalBriefs[orgKey] ?? null,
          onRequest: () => {
            if (!canWriteSign || renewalBriefPendingHere) return;
            renewalBriefMutation.mutate({ language: locale === 'en' ? 'en' : 'vi', slug: orgKey });
          },
        }
      : undefined;

  const isRemindableItem = (item: SignInstallmentPortfolioItem): boolean =>
    item.status === 'pending' &&
    item.envelopeStatus !== 'voided' &&
    item.envelopeStatus !== 'declined' &&
    item.envelopeStatus !== 'expired';

  const handleToggleRow = (id: string, checked: boolean) => {
    const remindableIds = new Set(items.filter(isRemindableItem).map((item) => item.id));
    setSelectedIds((prev) => {
      const livePrev = prev.filter((itemId) => remindableIds.has(itemId));
      if (checked) {
        if (!remindableIds.has(id) || livePrev.includes(id)) return livePrev;
        if (livePrev.length >= SIGN_RECEIVABLES_BATCH_REMIND_MAX) return livePrev;
        return [...livePrev, id];
      }
      return livePrev.filter((itemId) => itemId !== id);
    });
  };

  const handleToggleSelectAllVisible = (checked: boolean) => {
    if (!checked) {
      setSelectedIds([]);
      return;
    }
    const unpaidIds = items.filter(isRemindableItem).map((item) => item.id);
    setSelectedIds(capBatchReminderIds(unpaidIds));
  };

  const buildQuarterlyExportInput = (): QuarterlyReceivablesExportInput | null => {
    const data = portfolioQuery.data;
    if (!data) return null;
    const periodLabel = activeQuarter
      ? t('periodQuarterYear', { quarter: activeQuarter, year: String(yearFilter) })
      : t('periodAll');
    return {
      locale: locale === 'en' ? 'en' : 'vi',
      orgName: data.orgName ?? slug ?? 'Ludy',
      todayYmd: data.todayYmd,
      quarter: activeQuarter,
      year: activeYear,
      summary: data.summary,
      contractSummary: data.contractSummary,
      items,
      labels: {
        reportTitle: t('reportTitle'),
        periodLabel,
        sheetSummaryHeaderMetric: t('sheetSummaryMetric'),
        sheetSummaryHeaderValue: t('sheetSummaryValue'),
        metricPeriod: t('metricPeriod'),
        metricOrgName: t('metricOrgName'),
        metricReportDate: t('metricReportDate'),
        metricDistinctContracts: t('metricDistinctContracts'),
        metricSignedContracts: t('metricSignedContracts'),
        metricTotalValueVnd: t('metricTotalValueVnd'),
        metricCollectedVnd: t('metricCollectedVnd'),
        metricPendingVnd: t('metricPendingVnd'),
        metricOverdueVnd: t('metricOverdueVnd'),
        metricWaivedVnd: t('metricWaivedVnd'),
        colContract: t('csvColContract'),
        colCounterparty: t('csvColCounterparty'),
        colInstallment: t('csvColInstallment'),
        colAmountVnd: t('csvColAmount'),
        colDueDate: t('csvColDueDate'),
        colStatus: t('csvColStatus'),
        colPaymentCode: t('csvColPaymentCode'),
        colPaidAt: t('csvColPaidAt'),
        colReminderCount: t('csvColReminderCount'),
        printSectionSummary: t('printSectionSummary'),
        printSectionDetails: t('printSectionDetails'),
        printEmptyDetails: t('printEmptyDetails'),
        printSignPreparedBy: t('printSignPreparedBy'),
        printSignChiefAccountant: t('printSignChiefAccountant'),
        printSignDirector: t('printSignDirector'),
        bucketLabels: {
          overdue: t('bucketOverdue'),
          due_soon: t('bucketDueSoon'),
          pending: t('bucketPending'),
          paid: t('bucketPaid'),
          waived: t('bucketWaived'),
        },
      },
    };
  };

  const handleExportXlsx = () => {
    if (items.length === 0) return;
    const exportInput = buildQuarterlyExportInput();
    if (!exportInput) return;
    const bytes = buildQuarterlyReceivablesWorkbook(exportInput);
    const filename = quarterlyReceivablesWorkbookFilename(
      activeQuarter,
      activeYear,
      portfolioQuery.data?.todayYmd,
    );
    downloadQuarterlyReceivablesWorkbook(filename, bytes);
    toast(t('exportXlsxSuccess', { count: String(items.length) }), 'success');
  };

  const handlePrintSummary = () => {
    if (items.length === 0) return;
    const exportInput = buildQuarterlyExportInput();
    if (!exportInput) return;
    const html = buildQuarterlyReceivablesPrintHtml(exportInput);
    const opened = openQuarterlyReceivablesPrintWindow(html);
    if (!opened) {
      toast(t('printPdfPopupBlocked'), 'error');
    }
  };

  const handleExportCsv = () => {
    if (items.length === 0) return;
    const csv = buildSignReceivablesCsv(items, {
      headers: {
        contractTitle: t('csvColContract'),
        counterparty: t('csvColCounterparty'),
        installment: t('csvColInstallment'),
        amountVnd: t('csvColAmount'),
        dueDate: t('csvColDueDate'),
        statusBucket: t('csvColStatus'),
        paymentCode: t('csvColPaymentCode'),
        paidAt: t('csvColPaidAt'),
        reminderCount: t('csvColReminderCount'),
      },
      bucketLabels: {
        overdue: t('bucketOverdue'),
        due_soon: t('bucketDueSoon'),
        pending: t('bucketPending'),
        paid: t('bucketPaid'),
        waived: t('bucketWaived'),
      },
    });
    const filename = signReceivablesCsvFilename(portfolioQuery.data?.todayYmd);
    downloadSignReceivablesCsv(filename, csv);
    toast(t('exportCsvSuccess', { count: String(items.length) }), 'success');
  };

  const handleSubmitBatchRemind = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (batchSending) return;
    const targetItems = items
      .filter((item) => isRemindableItem(item) && selectedIds.includes(item.id))
      .slice(0, SIGN_RECEIVABLES_BATCH_REMIND_MAX);
    if (targetItems.length === 0) return;

    setBatchSending(true);
    const outcomes: BatchRemindOutcomeItem[] = [];
    const activeLang: 'vi' | 'en' = locale === 'en' ? 'en' : 'vi';

    try {
      for (const item of targetItems) {
        try {
          await signApi.sendInstallmentReminder({
            envelopeId: item.envelopeId,
            installmentId: item.id,
            channel: batchChannel,
            language: activeLang,
          });
          outcomes.push({
            id: item.id,
            envelopeTitle: item.envelopeTitle,
            label: item.label,
            ok: true,
          });
        } catch (err) {
          outcomes.push({
            id: item.id,
            envelopeTitle: item.envelopeTitle,
            label: item.label,
            ok: false,
            error: errorMessage(err),
          });
        }
      }

      setBatchOutcomes(outcomes);
      setBatchDialogOpen(false);
      setSelectedIds([]);
      await queryClient.invalidateQueries({ queryKey: ['sign', 'receivables'] });

      const succeeded = outcomes.filter((o) => o.ok).length;
      const failed = outcomes.length - succeeded;
      if (succeeded > 0) {
        toast(
          t('batchToastResult', {
            succeeded: String(succeeded),
            failed: String(failed),
          }),
          'success',
        );
      } else if (failed > 0) {
        toast(
          t('batchToastResult', {
            succeeded: String(succeeded),
            failed: String(failed),
          }),
          'error',
        );
      }
    } finally {
      setBatchSending(false);
    }
  };

  return (
    <SignReceivablesPanelView
      slug={slug}
      canWriteSign={canWriteSign}
      data={portfolioQuery.data}
      isLoading={portfolioQuery.isLoading}
      isError={portfolioQuery.isError}
      errorText={portfolioQuery.isError ? errorMessage(portfolioQuery.error) : undefined}
      bucketFilter={bucketFilter}
      onBucketFilterChange={(next) => {
        setBucketFilter(next);
        setSelectedIds([]);
      }}
      quarterFilter={quarterFilter}
      onQuarterFilterChange={(next) => {
        setQuarterFilter(next);
        setSelectedIds([]);
      }}
      yearFilter={yearFilter}
      onYearFilterChange={(next) => {
        setYearFilter(next);
        setSelectedIds([]);
      }}
      yearOptions={yearOptions}
      search={search}
      onSearchChange={(next) => {
        setSearch(next);
        setSelectedIds([]);
      }}
      selectedIds={selectedIds}
      onToggleRow={handleToggleRow}
      onToggleSelectAllVisible={handleToggleSelectAllVisible}
      onExportCsv={handleExportCsv}
      onExportXlsx={handleExportXlsx}
      onPrintSummary={handlePrintSummary}
      onOpenBatchRemind={() => setBatchDialogOpen(true)}
      batchDialogOpen={batchDialogOpen}
      batchChannel={batchChannel}
      onBatchChannelChange={setBatchChannel}
      batchSending={batchSending}
      batchOutcomes={batchOutcomes}
      onCloseBatchDialog={() => {
        if (!batchSending) setBatchDialogOpen(false);
      }}
      onSubmitBatchRemind={(event) => void handleSubmitBatchRemind(event)}
      radarDeposits={renewalsQuery.data?.deposits}
      depositProfile={depositProfileQuery.data?.profile ?? null}
      renewals={renewalsQuery.data?.items}
      renewalsLoading={renewalsSupported && renewalsQuery.isLoading}
      renewalsError={renewalsSupported && renewalsQuery.isError}
      calendarInstallments={calendarQuery.data?.items}
      calendarLoading={calendarQuery.isLoading}
      calendarError={calendarQuery.isError}
      calendarTruncated={calendarTruncated}
      renewalVy={renewalVy}
      canCreateFollowupFor={canCreateFollowupFor}
      onOpenRenewalFollowup={onOpenRenewalFollowup}
      onOpenRenewalAddendum={onOpenRenewalAddendum}
    />
  );
}
