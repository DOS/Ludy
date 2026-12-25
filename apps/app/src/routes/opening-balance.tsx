import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useId, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  isGlobalPack,
  isInternationalRegime,
  OPENING_BALANCE_MAX_ROWS,
  vietnamToday,
  type OpeningBalanceRow,
  type OpeningEntryError,
  type OpeningRowError,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { ConfirmDialog } from '../components/confirm-dialog.tsx';
import { DateInput } from '../components/date-input.tsx';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { OpeningInvoiceCarryOverBanner } from '../components/opening-invoice-carryover-banner.tsx';
import { OpeningInvoiceDraftPanel } from '../components/opening-invoice-draft-panel.tsx';
import { StepUpPrompt } from '../components/two-factor.tsx';
import { CardSkeleton, DataTable, Empty, ErrorText, fieldErrorId, fieldHintId, Notice, PageHeader, TableSkeleton } from '../components/ui.tsx';
import { useFormat, useOrgCurrency } from '../i18n/provider.tsx';
import { errorMessage, getCurrentOrg, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import {
  buildOpeningBalanceCsv,
  countOpeningBalanceRows,
  downloadOpeningBalanceCsv,
  filterOpeningBalanceRows,
  isNonZeroOpeningAmount,
  localCalendarTodayIso,
  MAX_OPENING_BALANCE_SEARCH_LENGTH,
  normalizeOpeningBalanceSearchText,
  OPENING_BALANCE_ROW_FILTERS,
  openingBalanceCsvFilename,
  resolveOpeningBalanceAccountsDate,
  summarizeOpeningBalanceRows,
  type OpeningBalanceRowFilter,
} from '../lib/opening-balance-csv.ts';
import { buildTemplate, canImportOpeningBalance, sheetToRows, type SheetProblem } from '../lib/opening-balance.ts';
import { readFirstSheet, XlsxError } from '../lib/xlsx.ts';

type FileState =
  | { status: 'none' }
  | { status: 'reading' }
  | { status: 'read'; name: string; rows: OpeningBalanceRow[]; extraColumns: boolean }
  | { status: 'problem'; problem: SheetProblem | Exclude<XlsxError['reason'], 'macro' | 'formula'> };

function saveBytes(bytes: Uint8Array, filename: string) {
  const blob = new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

// Opening balances from Excel (#320, Refs #12512, #12877): download the active chart template, fill it, pick it with the date,
// read the kernel's check row by row, filter/export pre-posting audit CSVs, then post it as the entity's one opening entry (R3: a fresh second factor).
export function OpeningBalancePage() {
  // A file picked for one org or legal entity is never carried over to another: switching [slug, entity.legalEntityId] starts afresh.
  const { slug } = useParams({ strict: false }) as { slug: string };
  const entity = useChosenEntity();
  return <OpeningBalanceForm key={`${slug}:${entity.legalEntityId ?? ''}`} slug={slug} />;
}

function OpeningBalanceForm({ slug }: { slug: string }) {
  const t = useTranslations('openingBalance');
  const f = useFormat();
  const orgCurrency = useOrgCurrency();
  const org = useQuery(orpc.org.get.queryOptions());
  const orgMatchesSlug = Boolean(slug && !org.isPending && org.data !== undefined && org.data.slug === slug);
  const isGlobalOrg = orgMatchesSlug && isGlobalPack(org.data);
  const bookCurrency = orgMatchesSlug && org.data?.baseCurrency ? org.data.baseCurrency.trim().toUpperCase() : orgCurrency;
  const [asOf, setAsOf] = useState('');
  const [file, setFile] = useState<FileState>({ status: 'none' });
  const [rowFilter, setRowFilter] = useState<OpeningBalanceRowFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [csvFeedback, setCsvFeedback] = useState('');
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  // One key per checked sheet: a retry after the step-up is the same posting.
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  const allowed = orgMatchesSlug && canImportOpeningBalance(org.data?.role);
  // The file's problem and the missing date are linked to their fields (#1515).
  const fieldIds = useId();
  const asOfId = `${fieldIds}-as-of`;
  const fileId = `${fieldIds}-file`;
  const needsDate = file.status === 'read' && !asOf;

  // Each entity has its own opening entry (#1280): checked and posted for the one chosen in the shell.
  const entity = useChosenEntity();
  // Global orgs default to local calendar ISO date while VN orgs preserve vietnamToday() (#12877).
  const accountsDate = resolveOpeningBalanceAccountsDate(asOf, isGlobalOrg);
  const booksEffective = useQuery({
    ...orpc.booksRegime.effective.queryOptions({
      input: {
        ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
        date: accountsDate,
      },
    }),
    enabled: orgMatchesSlug && allowed && entity.ready,
  });
  const usesInternationalChart = booksEffective.data ? isInternationalRegime(booksEffective.data.regime) : isGlobalOrg;
  const arAccount = usesInternationalChart ? '1100' : '131';
  const apAccount = usesInternationalChart ? '2000' : '331';
  const accounts = useQuery({
    ...orpc.accounts.list.queryOptions({
      input: {
        ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
        date: accountsDate,
      },
    }),
    enabled: orgMatchesSlug && allowed && entity.ready,
  });
  const input = file.status === 'read' && asOf && entity.ready ? { asOf, rows: file.rows, legalEntityId: entity.legalEntityId } : null;
  const post = useMutation(orpc.openingBalance.post.mutationOptions({ onSuccess: () => void queryClient.invalidateQueries() }));
  // Once posted, the check is not run again (the invalidation after posting may still refresh it once).
  const preview = useQuery({
    ...orpc.openingBalance.preview.queryOptions({ input: input ?? { asOf: '2000-01-01', rows: [] } }),
    enabled: input !== null && orgMatchesSlug && allowed && !post.data,
  });
  const stepUp = isStepUpRequired(post.error);

  // The latest file picked: a slower read of an earlier pick never replaces it.
  const pick = useRef(0);
  const choose = async (picked: File | undefined) => {
    const current = ++pick.current;
    post.reset();
    setIdempotencyKey(crypto.randomUUID());
    setRowFilter('all');
    setSearchQuery('');
    setCsvFeedback('');
    if (!picked) {
      setFile({ status: 'none' });
      return;
    }
    setFile({ status: 'reading' });
    try {
      const result = sheetToRows(await readFirstSheet(new Uint8Array(await picked.arrayBuffer())), bookCurrency);
      if (current !== pick.current) return;
      setFile(result.ok ? { status: 'read', name: picked.name, rows: result.rows, extraColumns: result.extraColumns } : { status: 'problem', problem: result.problem });
    } catch (error) {
      if (current !== pick.current) return;
      setFile({ status: 'problem', problem: error instanceof XlsxError && error.reason !== 'macro' && error.reason !== 'formula' ? error.reason : 'not_xlsx' });
    }
  };

  // Active accounts for the chosen entity and effective date (TT133, TT99, US GAAP, UK GAAP, or IFRS for SMEs).
  const download = () => {
    if (!orgMatchesSlug || !accounts.data) return;
    saveBytes(
      buildTemplate(
        accounts.data.filter((a) => a.active),
        { isGlobal: usesInternationalChart, bookCurrency },
      ),
      t('templateFile', { org: org.data?.slug ?? getCurrentOrg() ?? 'org' }),
    );
  };

  const data = preview.data;
  const previewRows = useMemo(() => data?.rows ?? [], [data?.rows]);
  const shown = useMemo(() => previewRows.filter((r) => !r.skipped), [previewRows]);
  const rowCounts = useMemo(() => countOpeningBalanceRows(previewRows), [previewRows]);
  const filteredRows = useMemo(
    () => filterOpeningBalanceRows(shown, { status: rowFilter, query: searchQuery }),
    [shown, rowFilter, searchQuery],
  );
  const totalsSummary = useMemo(
    () => summarizeOpeningBalanceRows(shown, bookCurrency, { isGlobal: isGlobalOrg }),
    [shown, bookCurrency, isGlobalOrg],
  );
  const filteredSummary = useMemo(
    () => summarizeOpeningBalanceRows(filteredRows, bookCurrency, { isGlobal: isGlobalOrg }),
    [filteredRows, bookCurrency, isGlobalOrg],
  );

  if (org.error) {
    return (
      <>
        <PageHeader title={t('title')} subtitle={t('subtitle')} info={t('subtitleInfo')} />
        <ErrorText>{errorMessage(org.error)}</ErrorText>
      </>
    );
  }
  if (org.isPending || !orgMatchesSlug) {
    return (
      <div className="accounting-shimmer space-y-4" data-testid="opening-balance-skeleton">
        <div className="mb-6 space-y-2">
          <Skeleton className="h-6 w-56 max-w-full" />
          <Skeleton className="h-4 w-80 max-w-full" />
        </div>
        <CardSkeleton className="min-h-[124px]" />
        <CardSkeleton className="min-h-[136px]" />
        <CardSkeleton className="min-h-[140px]" />
      </div>
    );
  }
  if (!allowed) {
    return (
      <>
        <PageHeader title={t('title')} subtitle={t('subtitle')} info={t('subtitleInfo')} />
        <ErrorText>{t('notAllowed')}</ErrorText>
      </>
    );
  }

  const skipped = rowCounts.skipped;
  const rowsWithErrors = rowCounts.errors;
  const hasActiveFilter = rowFilter !== 'all' || normalizeOpeningBalanceSearchText(searchQuery).length > 0;
  const sendPost = () => {
    if (input && orgMatchesSlug) post.mutate({ ...input, idempotencyKey });
  };

  const resetFilters = () => {
    setRowFilter('all');
    setSearchQuery('');
    setCsvFeedback('');
  };

  const formatRowError = (code: OpeningRowError): string =>
    code === 'AMOUNT_FRACTION' && bookCurrency !== 'VND'
      ? t('rowErrors.AMOUNT_FRACTION_GLOBAL', { currency: bookCurrency })
      : t(`rowErrors.${code}`, { ar: arAccount, ap: apAccount });

  const formatEntryError = (code: OpeningEntryError): string =>
    t(`entryErrors.${code}`, {
      date: f.date(code === 'OPENING_EXISTS' ? data?.openingEntry?.entryDate : data?.firstEntryDate),
    });

  const csvLabels = (asOfDate: string) => ({
    headers: {
      rowNo: t('csv.headers.rowNo'),
      accountCode: t('csv.headers.accountCode'),
      accountName: t('csv.headers.accountName'),
      debit: t('csv.headers.debit'),
      credit: t('csv.headers.credit'),
      currency: t('csv.headers.currency'),
      partyTaxCode: usesInternationalChart ? t('csv.headers.partyTaxId') : t('csv.headers.partyTaxCode'),
      partyName: t('csv.headers.partyName'),
      invoiceNumber: t('csv.headers.invoiceNumber'),
      issueDate: t('csv.headers.issueDate'),
      dueDate: t('csv.headers.dueDate'),
      status: t('csv.headers.status'),
      errors: t('csv.headers.errors'),
    },
    statusValid: t('csv.statusValid'),
    statusError: t('csv.statusError'),
    totalsRowLabel: t('csv.totalsRowLabel'),
    totalsAsOf: t('csv.totalsAsOf', { date: asOfDate }),
    balancedLabel: t('stats.balanced'),
    outOfBalanceLabel: t('stats.outOfBalance'),
    formatRowError,
    formatEntryError,
  });

  const handleExportWorkpaperCsv = () => {
    if (!orgMatchesSlug || !data || shown.length === 0) return;
    // Read live search input synchronously at click time so rapid typing never exports stale rows (#12877).
    const liveQuery = searchInputRef.current?.value ?? searchQuery;
    const liveHasFilter = rowFilter !== 'all' || normalizeOpeningBalanceSearchText(liveQuery).length > 0;
    const rowsToExport = liveHasFilter
      ? filterOpeningBalanceRows(shown, { status: rowFilter, query: liveQuery })
      : shown;
    if (rowsToExport.length === 0) {
      setCsvFeedback(t('csv.noRowsToExport'));
      return;
    }
    const scope = liveHasFilter ? 'filtered' : 'all';
    const csv = buildOpeningBalanceCsv({
      rows: rowsToExport,
      asOf: data.asOf,
      currency: bookCurrency,
      isGlobal: isGlobalOrg,
      entryErrors: scope === 'all' ? data.errors : undefined,
      labels: csvLabels(data.asOf),
    });
    const filename = openingBalanceCsvFilename({
      orgSlug: org.data?.slug ?? slug,
      asOf: data.asOf,
      scope,
      fallbackDateIso: isGlobalOrg ? localCalendarTodayIso() : vietnamToday(),
    });
    if (downloadOpeningBalanceCsv(filename, csv)) {
      setCsvFeedback(
        scope === 'filtered'
          ? t('csv.exportedFiltered', { count: rowsToExport.length })
          : t('csv.exportedWorkpaper', { count: rowsToExport.length }),
      );
    }
  };

  const handleExportErrorsCsv = () => {
    if (!orgMatchesSlug || !data || rowsWithErrors === 0) return;
    // Read live search input synchronously at click time so filtered error triage exports match the visible input (#12877).
    const liveQuery = searchInputRef.current?.value ?? searchQuery;
    const errorRows = filterOpeningBalanceRows(shown, { status: 'errors', query: liveQuery });
    if (errorRows.length === 0) {
      setCsvFeedback(t('csv.noErrorsToExport'));
      return;
    }
    const csv = buildOpeningBalanceCsv({
      rows: errorRows,
      asOf: data.asOf,
      currency: bookCurrency,
      isGlobal: isGlobalOrg,
      labels: csvLabels(data.asOf),
    });
    const filename = openingBalanceCsvFilename({
      orgSlug: org.data?.slug ?? slug,
      asOf: data.asOf,
      scope: 'errors',
      fallbackDateIso: isGlobalOrg ? localCalendarTodayIso() : vietnamToday(),
    });
    if (downloadOpeningBalanceCsv(filename, csv)) {
      setCsvFeedback(t('csv.exportedErrors', { count: errorRows.length }));
    }
  };

  const filterLabelOf = (choice: OpeningBalanceRowFilter): string => {
    if (choice === 'errors') return t('filters.errors');
    if (choice === 'valid') return t('filters.valid');
    return t('filters.all');
  };

  return (
    <>
      <PageHeader title={t('title')} subtitle={t('subtitle')} info={t('subtitleInfo')} />
      <div className="accounting-entry-reveal min-w-0 space-y-4">
        <OpeningInvoiceCarryOverBanner enabled={orgMatchesSlug} bookCurrency={bookCurrency} />
        <Card className="block min-w-0 p-4">
          <h2 className="text-sm font-medium text-foreground">{t('stepTemplate')}</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {usesInternationalChart ? t('templateHintGlobal', { currency: bookCurrency }) : t('templateHint')}
          </p>
          <Button
            className="mt-3 max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
            variant="outline"
            onClick={download}
            disabled={!orgMatchesSlug || !accounts.data}
            data-testid="opening-balance-download-template-btn"
          >
            {t('downloadTemplate')}
          </Button>
        </Card>

        <Card className="block min-w-0 p-4">
          <h2 className="text-sm font-medium text-foreground">{t('stepFile')}</h2>
          <div className="mt-3 flex flex-wrap items-end gap-3">
            <label className="text-xs">
              <span className="text-subtle-foreground">{t('asOf')}</span>
              <DateInput
                aria-describedby={needsDate ? fieldHintId(asOfId) : undefined}
                value={asOf}
                onChange={(next) => {
                  post.reset();
                  setIdempotencyKey(crypto.randomUUID());
                  setRowFilter('all');
                  setSearchQuery('');
                  setCsvFeedback('');
                  setAsOf(next);
                }}
                className="mt-1 w-44"
                inputClassName="max-md:min-h-11 pointer-coarse:min-h-11"
                data-testid="opening-balance-as-of-input"
              />
            </label>
            <label className="min-w-0 text-xs">
              <span className="text-subtle-foreground">{t('file')}</span>
              <Input
                aria-invalid={file.status === 'problem' || undefined}
                aria-describedby={file.status === 'problem' ? fieldErrorId(fileId) : undefined}
                type="file"
                accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                onChange={(e) => void choose(e.target.files?.[0])}
                className="mt-1 w-72 max-w-full max-md:min-h-11 pointer-coarse:min-h-11"
                data-testid="opening-balance-file-input"
              />
            </label>
          </div>
          {file.status === 'reading' && (
            <p className="mt-3 text-sm text-muted-foreground" role="status" aria-live="polite">
              {t('reading')}
            </p>
          )}
          {file.status === 'problem' && (
            <div className="accounting-panel-reveal mt-3">
              <ErrorText id={fieldErrorId(fileId)}>{t(`fileProblems.${file.problem}`, { max: OPENING_BALANCE_MAX_ROWS })}</ErrorText>
            </div>
          )}
          {file.status === 'read' && file.extraColumns && (
            <div className="accounting-panel-reveal mt-3">
              <Notice>{t('extraColumns')}</Notice>
            </div>
          )}
          {needsDate && (
            <p id={fieldHintId(asOfId)} className="mt-3 text-sm text-muted-foreground">
              {t('chooseDate')}
            </p>
          )}
        </Card>

        {input && (
          <Card className="accounting-panel-reveal accounting-below-fold block min-w-0 p-4">
            <h2 className="text-sm font-medium text-foreground">{t('stepPreview')}</h2>
            {preview.isLoading ? (
              <div className="accounting-shimmer mt-3 space-y-3" data-testid="opening-balance-preview-skeleton">
                <p className="text-sm text-muted-foreground" role="status" aria-live="polite">
                  {t('checking')}
                </p>
                <TableSkeleton columns={5} rows={5} rowClassName="min-h-11 py-2" />
              </div>
            ) : preview.error ? (
              <div className="accounting-panel-reveal mt-3">
                <ErrorText>{errorMessage(preview.error)}</ErrorText>
              </div>
            ) : data ? (
              <div className="mt-3 min-w-0 space-y-3">
                {/* Once posted, a check that ran again would report the entry just posted as the one in force. */}
                {!post.data &&
                  data.errors.map((code) => (
                    <ErrorText key={code}>
                      {formatEntryError(code)}{' '}
                      {code === 'OPENING_EXISTS' && data.openingEntry && (
                        <Link
                          to="/$slug/journal"
                          params={{ slug }}
                          hash={`entry-${data.openingEntry.id}`}
                          className="inline-flex items-center rounded-sm text-link underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11 pointer-coarse:min-h-11"
                        >
                          {t('viewEntry')}
                        </Link>
                      )}
                    </ErrorText>
                  ))}

                <StatStrip
                  columns={4}
                  className="grid-cols-1 sm:grid-cols-2 lg:grid-cols-4"
                  aria-label={t('stats.groupLabel')}
                  data-testid="opening-balance-stat-strip"
                >
                  <StatCard
                    density="compact"
                    className="min-w-0 break-words"
                    label={t('stats.totalDebit')}
                    value={f.money(totalsSummary.totalDebit, bookCurrency)}
                    hint={
                      hasActiveFilter
                        ? t('stats.filteredSubtotal', { amount: f.money(filteredSummary.totalDebit, bookCurrency) })
                        : undefined
                    }
                    data-testid="opening-balance-stat-debit"
                  />
                  <StatCard
                    density="compact"
                    className="min-w-0 break-words"
                    label={t('stats.totalCredit')}
                    value={f.money(totalsSummary.totalCredit, bookCurrency)}
                    hint={
                      hasActiveFilter
                        ? t('stats.filteredSubtotal', { amount: f.money(filteredSummary.totalCredit, bookCurrency) })
                        : undefined
                    }
                    data-testid="opening-balance-stat-credit"
                  />
                  <StatCard
                    density="compact"
                    className="min-w-0 break-words"
                    label={t('stats.difference')}
                    value={f.money(totalsSummary.difference, bookCurrency)}
                    delta={totalsSummary.isBalanced ? t('stats.balanced') : t('stats.outOfBalance')}
                    deltaTone={totalsSummary.isBalanced ? 'positive' : 'negative'}
                    data-testid="opening-balance-stat-difference"
                  />
                  <StatCard
                    density="compact"
                    className="min-w-0 break-words"
                    label={t('stats.rowsHealth')}
                    value={t('stats.validOfTotal', { valid: f.number(rowCounts.valid), total: f.number(rowCounts.all) })}
                    delta={rowsWithErrors > 0 ? t('stats.errorCount', { count: rowsWithErrors }) : t('stats.noErrors')}
                    deltaTone={rowsWithErrors > 0 ? 'negative' : 'positive'}
                    hint={skipped > 0 ? t('skipped', { count: skipped }) : undefined}
                    data-testid="opening-balance-stat-rows"
                  />
                </StatStrip>

                <p className="sr-only" role="status" aria-live="polite" data-testid="opening-balance-live-status">
                  {t('totals', {
                    debit: f.money(totalsSummary.totalDebit, bookCurrency),
                    credit: f.money(totalsSummary.totalCredit, bookCurrency),
                  })}{' '}
                  {!totalsSummary.isBalanced
                    ? t('difference', { difference: f.money(totalsSummary.difference, bookCurrency) })
                    : t('stats.balanced')}
                </p>

                {data.invoices > 0 && (
                  <p className="text-xs text-subtle-foreground">
                    {usesInternationalChart ? t('invoicesSummaryGlobal', { count: data.invoices }) : t('invoicesSummary', { count: data.invoices })}
                  </p>
                )}
                {rowsWithErrors > 0 && <p className="text-sm text-destructive">{t('rowsWithErrors', { count: rowsWithErrors })}</p>}

                {shown.length > 0 && (
                  <>
                    <div
                      className="flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-lg border bg-muted/20 p-3"
                      data-testid="opening-balance-toolbar"
                    >
                      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                        <div className="w-full min-w-0 sm:max-w-xs">
                          <Input
                            ref={searchInputRef}
                            type="search"
                            value={searchQuery}
                            maxLength={MAX_OPENING_BALANCE_SEARCH_LENGTH}
                            placeholder={
                              usesInternationalChart
                                ? t('filters.searchPlaceholderGlobal')
                                : t('filters.searchPlaceholder')
                            }
                            aria-label={
                              usesInternationalChart
                                ? t('filters.searchLabelGlobal')
                                : t('filters.searchLabel')
                            }
                            className="min-h-11 w-full min-w-0 pointer-coarse:min-h-11"
                            onChange={(e) => {
                              setSearchQuery(e.target.value);
                              setCsvFeedback('');
                            }}
                            data-testid="opening-balance-search-input"
                          />
                        </div>
                        <div
                          className="flex flex-wrap items-center gap-1.5"
                          role="group"
                          aria-label={t('filters.groupLabel')}
                          data-testid="opening-balance-filter-pills"
                        >
                          {OPENING_BALANCE_ROW_FILTERS.map((choice) => {
                            const active = rowFilter === choice;
                            return (
                              <Button
                                key={choice}
                                type="button"
                                size="sm"
                                variant={active ? 'default' : 'outline'}
                                aria-pressed={active}
                                className="min-h-11 gap-1.5 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                                onClick={() => {
                                  setRowFilter(choice);
                                  setCsvFeedback('');
                                }}
                                data-testid={`opening-balance-filter-${choice}`}
                              >
                                <span>{filterLabelOf(choice)}</span>
                                <span
                                  className={cn(
                                    'inline-flex min-w-5 items-center justify-center rounded-full px-1.5 py-0.5 font-mono text-xs leading-none tabular-nums',
                                    active ? 'bg-primary-foreground/20 text-primary-foreground' : 'bg-muted text-muted-foreground',
                                  )}
                                  data-testid={`opening-balance-filter-count-${choice}`}
                                >
                                  {f.number(rowCounts[choice])}
                                </span>
                              </Button>
                            );
                          })}
                        </div>
                      </div>

                      <div className="flex w-full flex-wrap items-center justify-end gap-2 sm:w-auto">
                        {hasActiveFilter && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                            onClick={resetFilters}
                            data-testid="opening-balance-filter-reset"
                          >
                            {t('filters.reset')}
                          </Button>
                        )}
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="min-h-11 shrink-0 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                          disabled={!orgMatchesSlug || shown.length === 0}
                          aria-label={t('csv.exportWorkpaperAria')}
                          onClick={handleExportWorkpaperCsv}
                          data-testid="opening-balance-export-workpaper-csv"
                        >
                          {t('csv.exportWorkpaper')}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="min-h-11 shrink-0 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                          disabled={!orgMatchesSlug || rowsWithErrors === 0}
                          aria-label={t('csv.exportErrorsAria')}
                          onClick={handleExportErrorsCsv}
                          data-testid="opening-balance-export-errors-csv"
                        >
                          {t('csv.exportErrors')}
                        </Button>
                      </div>
                    </div>

                    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                      <p className="tabular-nums" role="status" aria-live="polite" data-testid="opening-balance-filter-summary">
                        {t('filters.showing', { shown: filteredRows.length, total: rowCounts.all })}
                      </p>
                      <p
                        className="min-w-0 break-words text-foreground"
                        role="status"
                        aria-live="polite"
                        data-testid="opening-balance-csv-feedback"
                      >
                        {csvFeedback}
                      </p>
                    </div>

                    {filteredRows.length === 0 ? (
                      <div className="accounting-panel-reveal" data-testid="opening-balance-filter-empty">
                        <Empty
                          compact
                          title={t('filters.noMatch')}
                          hint={t('filters.noMatchHint')}
                          action={
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                              onClick={resetFilters}
                              data-testid="opening-balance-empty-reset"
                            >
                              {t('filters.reset')}
                            </Button>
                          }
                        />
                      </div>
                    ) : (
                      <div className="accounting-table-region min-w-0">
                        <DataTable
                          stacked
                          numeric={[2, 3]}
                          head={[t('columns.row'), t('columns.account'), t('columns.debit'), t('columns.credit'), t('columns.status')]}
                        >
                          {filteredRows.map((r) => (
                            <TableRow key={r.rowNo} className="hover:bg-transparent">
                              <TableCell data-label={t('columns.row')} className="text-subtle-foreground tabular-nums">
                                {r.rowNo}
                              </TableCell>
                              <TableCell data-label={t('columns.account')} className="min-w-0 break-words">
                                <span className="font-mono text-foreground">{r.accountCode}</span>{' '}
                                <span className="text-muted-foreground">{r.accountName}</span>
                                {(r.partyTaxCode || r.partyName) && (
                                  <span className="block break-words text-xs text-subtle-foreground">
                                    {[r.partyTaxCode, r.partyName].filter(Boolean).join(' · ')}
                                  </span>
                                )}
                                {(r.invoiceNumber || r.issueDate || r.dueDate) && (
                                  <span className="block break-words text-xs text-subtle-foreground">
                                    {[
                                      r.invoiceNumber,
                                      r.issueDate ? (/^\d{4}-\d{2}-\d{2}$/.test(r.issueDate) ? f.date(r.issueDate) : r.issueDate) : null,
                                      r.dueDate
                                        ? t('dueDateLabel', { date: /^\d{4}-\d{2}-\d{2}$/.test(r.dueDate) ? f.date(r.dueDate) : r.dueDate })
                                        : null,
                                    ]
                                      .filter(Boolean)
                                      .join(' · ')}
                                  </span>
                                )}
                              </TableCell>
                              <TableCell data-label={t('columns.debit')} className="text-right tabular-nums">
                                {isNonZeroOpeningAmount(r.debit) ? f.money(r.debit, bookCurrency) : ''}
                              </TableCell>
                              <TableCell data-label={t('columns.credit')} className="text-right tabular-nums">
                                {isNonZeroOpeningAmount(r.credit) ? f.money(r.credit, bookCurrency) : ''}
                              </TableCell>
                              <TableCell data-label={t('columns.status')} className="min-w-0 break-words">
                                {r.errors.length === 0 ? (
                                  <Badge variant="secondary" className="accounting-status-badge">
                                    {t('rowOk')}
                                  </Badge>
                                ) : (
                                  <ul className="space-y-0.5 text-xs text-destructive">
                                    {r.errors.map((code) => (
                                      <li key={code}>{formatRowError(code)}</li>
                                    ))}
                                  </ul>
                                )}
                              </TableCell>
                            </TableRow>
                          ))}
                        </DataTable>
                      </div>
                    )}
                  </>
                )}
                {post.data ? (
                  <div className="accounting-panel-reveal">
                    <Notice>
                      {t('posted')}{' '}
                      <Link
                        to="/$slug/journal"
                        params={{ slug }}
                        hash={`entry-${post.data.journalEntryId}`}
                        className="inline-flex items-center rounded-sm underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11 pointer-coarse:min-h-11"
                      >
                        {t('viewEntry')}
                      </Link>
                    </Notice>
                  </div>
                ) : (
                  data.ok && (
                    <Alert className="accounting-panel-reveal">
                      <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
                        <span>{data.invoices > 0 ? t('readyWithInvoices', { lines: data.lines, invoices: data.invoices }) : t('ready', { lines: data.lines })}</span>
                        <ConfirmDialog
                          disabled={post.isPending}
                          title={t('postConfirmTitle')}
                          description={
                            data.invoices > 0
                              ? t('postConfirmDescriptionWithInvoices', {
                                  date: f.date(asOf),
                                  lines: data.lines,
                                  invoices: data.invoices,
                                  debit: f.money(totalsSummary.totalDebit, bookCurrency),
                                  credit: f.money(totalsSummary.totalCredit, bookCurrency),
                                })
                              : t('postConfirmDescription', {
                                  date: f.date(asOf),
                                  lines: data.lines,
                                  debit: f.money(totalsSummary.totalDebit, bookCurrency),
                                  credit: f.money(totalsSummary.totalCredit, bookCurrency),
                                })
                          }
                          confirm={t('postConfirmAction')}
                          render={<Button type="button" className="min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" loading={post.isPending} disabled={post.isPending} data-testid="opening-balance-post-btn" />}
                          onConfirm={sendPost}
                        >
                          {t('post')}
                        </ConfirmDialog>
                      </AlertDescription>
                    </Alert>
                  )
                )}
                {/* After a fresh code, the refused request is sent again as it was, under the same idempotency key. */}
                {stepUp && (
                  <div className="accounting-panel-reveal">
                    <StepUpPrompt action={t('stepUp')} onVerified={() => post.variables && post.mutate(post.variables)} onCancel={() => post.reset()} />
                  </div>
                )}
                {post.error && !stepUp && <ErrorText>{errorMessage(post.error)}</ErrorText>}
              </div>
            ) : null}
          </Card>
        )}
        <OpeningInvoiceDraftPanel enabled={orgMatchesSlug} isGlobal={usesInternationalChart} bookCurrency={bookCurrency} />
      </div>
    </>
  );
}
