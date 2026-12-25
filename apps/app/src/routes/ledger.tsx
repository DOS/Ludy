// Ledger reports (issue #321): for a month, quarter or year, the trial balance, the general ledger of one account and
// the receivables and payables per party, from posted entries, with one Excel workbook of all of them. The period
// lock (#329) and the year archive have their own Kết thúc kỳ tab (#3602). The financial statements tab (issue #154) shows the DRAFT B01-DNN and B02-DNN
// of the same period, with a workbook of its own.
import { Fragment, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useLocale, useTranslations } from 'use-intl';
import { isGlobalPack, type AccountingBasis, type StatementKind, type StatementVarianceMap } from '@ludy/kernel-contract';
import { Alert } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { SegmentedControl, SegmentedControlItem } from '@ludy/ui/components/segmented-control';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { cn } from '@ludy/ui/lib/utils';
import { CashVsAccrualBridgeCard } from '../components/cash-vs-accrual-bridge.tsx';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import {
  InternationalStatementsPanel,
  type InternationalCompareMode,
  type InternationalStatementLineClick,
} from '../components/finance/international-statements-panel.tsx';
import {
  StatementDrilldownSheet,
  StatementVarianceCommentaryCard,
  VariancePctBadge,
  type StatementDrilldownTarget,
} from '../components/finance/statement-drilldown-sheet.tsx';
import { PartyBalanceConfirmationDialog } from '../components/party-balance-confirmation-dialog.tsx';
import { PeriodLockPanel } from '../components/period-lock.tsx';
import { Tt58BooksPanel } from '../components/tt58-books-panel.tsx';
import { Tt58StatementsPanel } from '../components/tt58-statements-panel.tsx';
import { YearArchivePanel } from '../components/year-archive.tsx';
import { DataTable, Empty, ErrorText, LoadError, MoneyText, Notice, PageCanvas, PageHeader, TableSkeleton, TOTAL_RULE } from '../components/ui.tsx';
import { useFormat, useOrgCurrency } from '../i18n/provider.tsx';
import { apiFetch, errorMessage, getCurrentOrg, orpc } from '../lib/api.ts';
import { effectiveFiscalYearEndMonth, exportQuery } from '../lib/legal-entity-choice.ts';
import { withSearch } from '../lib/search.ts';
import { partySearch } from '../lib/parties.ts';
import {
  computeFallbackLineVariance,
  formatDeltaMoney,
  isDrillableStatementLineCode,
  varianceAmountToneClass,
} from '../lib/statement-variance.ts';
import {
  LEDGER_TABS,
  b02Comparison,
  balanceSide,
  columnAmount,
  defaultLedgerPeriod,
  ledgerChoiceOf,
  ledgerPeriodKey,
  ledgerYearOptions,
  switchLedgerKind,
  type LedgerPeriodChoice,
  type LedgerPeriodKind,
  type LedgerSearch,
  type LedgerTab,
  type StatementCompare,
} from '../lib/ledger.ts';
import {
  TRIAL_BALANCE_CLASS_FILTERS,
  ZERO_PARTY_TOTALS,
  accountLedgerCsvFilename,
  buildAccountLedgerCsv,
  buildPartiesCsv,
  buildTrialBalanceCsv,
  countTrialBalanceByClass,
  detectLedgerChartStyle,
  downloadLedgerCsv,
  filterPartyRows,
  filterTrialBalanceRows,
  partiesCsvFilename,
  summarizePartyTotals,
  summarizeTrialBalanceTotals,
  trialBalanceCsvFilename,
  type LedgerTrialBalanceRow,
  type TrialBalanceClassFilter,
} from '../lib/ledger-csv.ts';
import { yearOptions } from '../lib/vat.ts';

interface PartyRow {
  partyId: string | null;
  partyName: string | null;
  partyTaxCode: string | null;
  opening: string;
  increase: string;
  decrease: string;
  closing: string;
}

interface PartyLedger {
  rows: PartyRow[];
  totals: { opening: string; increase: string; decrease: string; closing: string };
}

const NUM = 'text-right tabular-nums';
const EMPTY_TB_ROWS: readonly LedgerTrialBalanceRow[] = [];

function Balance({ value }: { value: string }) {
  const t = useTranslations('ledger');
  const f = useFormat();
  const { side, amount } = balanceSide(value);
  if (side === null) return <>{f.money('0')}</>;
  return <>{side === 'debit' ? t('balanceDebit', { amount: f.money(amount) }) : t('balanceCredit', { amount: f.money(amount) })}</>;
}

// No entry up to the end of the period (#1256): the books fill from approved proposals and the opening balances.
function LedgerEmpty() {
  const t = useTranslations('ledger');
  const { slug } = useParams({ strict: false }) as { slug: string };
  return (
    <Empty
      title={t('trialBalanceEmpty')}
      hint={t('trialBalanceEmptyHint')}
      action={
        <Link to="/$slug/journal/opening-balances" params={{ slug }} className={buttonVariants({ variant: 'outline' })}>
          {t('openOpeningBalances')}
        </Link>
      }
    />
  );
}

// customers: each party's name opens it on the customers screen (#670).
function PartyTable({
  ledger,
  partyLabel,
  accountCode,
  isGlobalOrg = false,
  customers = false,
  canConfirm = false,
  isFiltered = false,
  onResetFilters,
  periodFrom,
  periodTo,
  legalEntityId,
}: {
  ledger: PartyLedger;
  partyLabel: string;
  accountCode: string;
  isGlobalOrg?: boolean;
  customers?: boolean;
  canConfirm?: boolean;
  isFiltered?: boolean;
  onResetFilters?: (() => void) | undefined;
  periodFrom: string;
  periodTo: string;
  legalEntityId?: string | undefined;
}) {
  const t = useTranslations('ledger');
  const tc = useTranslations('balanceConfirmation');
  const f = useFormat();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const [confirmParty, setConfirmParty] = useState<{ id: string; name: string } | null>(null);
  useEffect(() => {
    setConfirmParty(null);
  }, [slug, legalEntityId, accountCode]);
  useEffect(() => {
    if (!canConfirm) setConfirmParty(null);
  }, [canConfirm]);
  const taxColLabel = isGlobalOrg ? t('columns.taxId') : t('columns.taxCode');
  // Map Vietnam (131/331) and Global (1100/2000) AR/AP control accounts to the confirmation direction ('131' | '331').
  const confirmAccountCode: '131' | '331' | null =
    accountCode === '131' || accountCode === '1100'
      ? '131'
      : accountCode === '331' || accountCode === '2000'
        ? '331'
        : null;
  const showConfirm = canConfirm && confirmAccountCode !== null;
  if (ledger.rows.length === 0) {
    if (isFiltered) {
      return (
        <Empty
          compact
          title={t('filters.partiesNoMatchTitle')}
          hint={t('filters.partiesNoMatchHint')}
          action={
            onResetFilters ? (
              <Button type="button" variant="outline" className="min-h-11" onClick={onResetFilters}>
                {t('filters.reset')}
              </Button>
            ) : undefined
          }
        />
      );
    }
    return <Empty title={t('partiesEmpty')} hint={t('partiesEmptyHint')} />;
  }
  return (
    <>
      <div className="accounting-table-region accounting-stacked-cv">
        <DataTable scrollFade
          stickyFirstCol
          stacked
          numeric={[2, 3, 4, 5]}
          head={[
            taxColLabel,
            partyLabel,
            t('columns.opening'),
            t('columns.increase'),
            t('columns.decrease'),
            t('columns.closing'),
            ...(showConfirm ? [''] : []),
          ]}
          foot={
            <TableRow>
              <TableCell />
              <TableCell className="text-foreground">{isFiltered ? t('filters.filteredTotal') : t('total')}</TableCell>
              <TableCell data-label={t('columns.opening')} className={NUM}>{f.money(ledger.totals.opening)}</TableCell>
              <TableCell data-label={t('columns.increase')} className={NUM}>{f.money(ledger.totals.increase)}</TableCell>
              <TableCell data-label={t('columns.decrease')} className={NUM}>{f.money(ledger.totals.decrease)}</TableCell>
              <TableCell data-label={t('columns.closing')} className={NUM}>{f.money(ledger.totals.closing)}</TableCell>
              {showConfirm && <TableCell />}
            </TableRow>
          }>
          {ledger.rows.map((row) => (
            <TableRow key={row.partyId ?? 'none'}>
              <TableCell data-label={taxColLabel} className="font-mono text-xs text-muted-foreground">{row.partyTaxCode ?? ''}</TableCell>
              <TableCell className="text-foreground">
                {row.partyId === null ? (
                  t('noParty')
                ) : customers ? (
                  <Link to="/$slug/customers" params={{ slug }} search={{ q: partySearch({ taxCode: row.partyTaxCode, name: row.partyName }) }} className="text-link hover:underline">
                    {row.partyName ?? ''}
                  </Link>
                ) : (
                  (row.partyName ?? '')
                )}
              </TableCell>
              <TableCell data-label={t('columns.opening')} className={NUM}>{f.money(row.opening)}</TableCell>
              <TableCell data-label={t('columns.increase')} className={NUM}>{f.money(row.increase)}</TableCell>
              <TableCell data-label={t('columns.decrease')} className={NUM}>{f.money(row.decrease)}</TableCell>
              <TableCell data-label={t('columns.closing')} className={`${NUM} font-medium text-foreground`}>{f.money(row.closing)}</TableCell>
              {showConfirm && (
                <TableCell className="text-right">
                  {row.partyId !== null && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="min-h-11"
                      aria-label={tc('actionOf', { name: row.partyName ?? '' })}
                      onClick={() => setConfirmParty({ id: row.partyId as string, name: row.partyName ?? '' })}
                    >
                      {tc('action')}
                    </Button>
                  )}
                </TableCell>
              )}
            </TableRow>
          ))}
        </DataTable>
      </div>
      {showConfirm && confirmParty && confirmAccountCode !== null && (
        <PartyBalanceConfirmationDialog
          open={confirmParty !== null}
          onOpenChange={(open) => {
            if (!open) setConfirmParty(null);
          }}
          partyId={confirmParty.id}
          partyName={confirmParty.name}
          legalEntityId={legalEntityId}
          defaultAccountCode={confirmAccountCode}
          defaultFromDate={periodFrom}
          defaultAsOfDate={periodTo}
          isGlobalPack={isGlobalOrg}
        />
      )}
    </>
  );
}

// How many lines of an account the tab loads at a time (#8172).
const ACCOUNT_PAGE = 200;

function AccountLedger({
  period,
  accountCode,
  slug,
  canExportCsv,
  bookCurrency,
}: {
  period: string;
  accountCode: string;
  slug: string;
  canExportCsv: boolean;
  bookCurrency: string;
}) {
  const t = useTranslations('ledger');
  const f = useFormat();
  const entity = useChosenEntity();
  const [exportedCount, setExportedCount] = useState<number | null>(null);
  useEffect(() => {
    setExportedCount(null);
  }, [slug, entity.legalEntityId, period, accountCode]);
  // The account's lines come ACCOUNT_PAGE at a time (#8172): the server works out the opening balance, the turnover, the closing balance and every running balance on the whole account, so the figures do not
  // depend on how many pages are loaded.
  const query = useInfiniteQuery({
    ...orpc.ledger.account.infiniteOptions({
      input: (offset: number) => ({ period, accountCode, legalEntityId: entity.legalEntityId, offset, limit: ACCOUNT_PAGE }),
      initialPageParam: 0,
      getNextPageParam: (last) => (last.offset + last.lines.length < last.total ? last.offset + last.lines.length : undefined),
    }),
    enabled: entity.ready,
  });
  if (query.isPending) return <TableSkeleton columns={9} rows={6} />;
  if (query.error) return <LoadError error={query.error} refetch={query.refetch} isFetching={query.isFetching} />;
  const pages = query.data?.pages ?? [];
  const first = pages[0];
  if (!first) return null;
  const ledger = { ...first, lines: pages.flatMap((page) => page.lines) };
  const isPartial = ledger.lines.length < ledger.total;

  function handleExportCsv() {
    if (!canExportCsv) return;
    const csv = buildAccountLedgerCsv(ledger, bookCurrency, {
      headers: {
        date: t('columns.date'),
        reference: t('columns.reference'),
        description: t('columns.description'),
        account: t('columns.lineAccount'),
        counter: t('columns.counter'),
        party: t('columns.party'),
        debit: t('columns.debit'),
        credit: t('columns.credit'),
        balance: t('columns.balance'),
        reversal: t('columns.reversal'),
        currency: t('columns.currency'),
      },
      openingRow: t('openingRow'),
      turnoverRow: t('turnoverRow'),
      closingRow: t('closingRow'),
      reversalYes: t('csv.reversalYes'),
      ...(isPartial ? { partialNotice: t('shown', { shown: String(ledger.lines.length), total: String(ledger.total) }) } : {}),
    });
    const filename = accountLedgerCsvFilename({
      orgSlug: slug,
      period,
      accountCode: ledger.account.code,
      partial: isPartial,
    });
    if (downloadLedgerCsv(filename, csv)) {
      setExportedCount(ledger.lines.length);
    }
  }

  return (
    <>
    <div className="flex flex-wrap items-center justify-between gap-2" data-testid="gl-toolbar">
      <p className="text-xs text-subtle-foreground" role="status" aria-live="polite" data-testid="gl-status">
        {exportedCount !== null
          ? isPartial
            ? t('csv.exportedAccountLedgerPartial', { shown: String(exportedCount), total: String(ledger.total), code: ledger.account.code })
            : t('csv.exportedAccountLedger', { count: String(exportedCount), code: ledger.account.code })
          : ''}
      </p>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="min-h-11 md:min-h-9"
        disabled={!canExportCsv}
        aria-label={
          isPartial
            ? t('csv.exportAccountLedgerPartialAria', {
                code: ledger.account.code,
                shown: String(ledger.lines.length),
                total: String(ledger.total),
              })
            : t('csv.exportAccountLedgerAria', {
                code: ledger.account.code,
                count: String(ledger.lines.length),
              })
        }
        onClick={handleExportCsv}
        data-testid="gl-export-csv"
      >
        {t('csv.exportButton')}
      </Button>
    </div>
    <div className="accounting-table-region">
    <DataTable scrollFade
      stickyFirstCol
      numeric={[6, 7, 8]}
      head={[
        t('columns.date'),
        t('columns.reference'),
        t('columns.description'),
        t('columns.lineAccount'),
        t('columns.counter'),
        t('columns.party'),
        t('columns.debit'),
        t('columns.credit'),
        t('columns.balance'),
      ]}
      foot={
        <>
          <TableRow>
            <TableCell className="text-foreground" colSpan={6}>
              {t('turnoverRow')}
            </TableCell>
            <TableCell className={NUM}>{f.money(ledger.debit)}</TableCell>
            <TableCell className={NUM}>{f.money(ledger.credit)}</TableCell>
            <TableCell />
          </TableRow>
          <TableRow>
            <TableCell className="text-foreground" colSpan={8}>
              {t('closingRow')}
            </TableCell>
            <TableCell className={NUM}>
              <Balance value={ledger.closing} />
            </TableCell>
          </TableRow>
        </>
      }>
      <TableRow>
        <TableCell colSpan={8}>
          <span className="text-muted-foreground">{t('openingRow')}</span>
        </TableCell>
        <TableCell className={NUM}>
          <Balance value={ledger.opening} />
        </TableCell>
      </TableRow>
      {ledger.lines.map((line, i) => (
        <TableRow key={`${line.entryId}-${i}`}>
          <TableCell className="text-muted-foreground tabular-nums">{f.date(line.entryDate)}</TableCell>
          <TableCell className="font-mono text-xs text-foreground">{line.reference ?? ''}</TableCell>
          <TableCell className="text-foreground">
            {line.description}
            {line.reversal && (
              <Badge variant="warning" className="ml-2 accounting-status-badge">
                {t('reversalBadge')}
              </Badge>
            )}
          </TableCell>
          <TableCell className="font-mono text-xs">{line.accountCode}</TableCell>
          <TableCell className="font-mono text-xs text-muted-foreground">{line.counterAccounts.join(', ')}</TableCell>
          <TableCell className="text-muted-foreground">{line.partyName ?? ''}</TableCell>
          <TableCell className={NUM}>{line.debit === '0' ? '' : f.money(line.debit)}</TableCell>
          <TableCell className={NUM}>{line.credit === '0' ? '' : f.money(line.credit)}</TableCell>
          <TableCell className={NUM}>
            <Balance value={line.balance} />
          </TableCell>
        </TableRow>
      ))}
      {ledger.lines.length === 0 && (
        <TableRow>
          <TableCell className="text-subtle-foreground" colSpan={9}>
            {t('ledgerEmpty')}
          </TableCell>
        </TableRow>
      )}
    </DataTable>
    </div>
      {ledger.total > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-3" data-testid="ledger-account-paging">
          <p className="text-sm text-subtle-foreground" role="status" data-testid="ledger-account-shown">
            {t('shown', { shown: String(ledger.lines.length), total: String(ledger.total) })}
          </p>
          {query.hasNextPage && (
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              loading={query.isFetchingNextPage}
              onClick={() => {
                setExportedCount(null);
                void query.fetchNextPage();
              }}
              data-testid="ledger-account-more"
            >
              {t('showMore')}
            </Button>
          )}
        </div>
      )}
    </>
  );
}

export interface StatementLine {
  code: string;
  label: string;
  amount: string;
  // A line that adds up earlier ones, bold as on the form.
  total: boolean;
}

export interface UnmappedRow {
  accountCode: string;
  accountName: string | null;
  partyName: string | null;
  amount: string;
}

// A column beside the statement's own (#2090, #10959): its heading, line amounts by code, optional server-computed
// variance map (Delta VND / Delta % / trend), and what its period's own statement would warn about.
export interface ExtraColumn {
  head: string;
  amounts: Record<string, string>;
  variance?: StatementVarianceMap | null | undefined;
  balanced?: boolean;
  unmapped: number;
}

// One statement: its lines with the codes of the form, totals in bold, Delta VND / Delta % columns when compared,
// click-to-drilldown on every non-header line, then the balances no line reads.
export function StatementTable({
  title,
  statement,
  control,
  amountHead,
  extra,
  lines,
  unmapped,
  totals = { assets: '200', sources: '500' },
  activeLineCode,
  drilldownSheetId,
  onLineClick,
}: {
  title: string;
  statement?: StatementKind | undefined;
  control?: ReactNode;
  amountHead: string;
  extra: ExtraColumn[];
  lines: StatementLine[];
  unmapped: UnmappedRow[];
  // The codes of total assets and total sources the unbalanced warning of a column names (200 and 500 under TT133, 280 and 440 under TT99).
  totals?: { assets: string; sources: string };
  activeLineCode?: string | null | undefined;
  drilldownSheetId?: string | undefined;
  onLineClick?: ((line: StatementLine, trigger: HTMLButtonElement) => void) | undefined;
}) {
  const t = useTranslations('ledger');
  const f = useFormat();
  const bookCurrency = useOrgCurrency();
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const tableHead = [
    t('columns.item'),
    t('columns.lineCode'),
    amountHead,
    ...extra.flatMap((c) => [c.head, t('columns.deltaVnd'), t('columns.deltaPct')]),
  ];
  const numericColumns = [2, ...extra.flatMap((_, i) => [3 + i * 3, 4 + i * 3, 5 + i * 3])];
  return (
    <section className="space-y-3" data-testid={statement ? `statement-table-${statement}` : undefined}>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0 space-y-0.5">
          <h2 className="text-base font-semibold text-foreground">{title}</h2>
          {onLineClick ? <p className="text-xs text-subtle-foreground">{t('drilldown.clickLineHint')}</p> : null}
        </div>
        {control}
      </div>
      {extra.map((column) => (
        <Fragment key={column.head}>
          {column.balanced === false && (
            <Alert className="border-warning/30 bg-warning/10 text-warning" role="status">
              {t('compareUnbalanced', { column: column.head, assets: totals.assets, sources: totals.sources })}
            </Alert>
          )}
          {column.unmapped > 0 && (
            <Alert className="border-warning/30 bg-warning/10 text-warning" role="status">
              {t('compareUnmapped', { column: column.head })}
            </Alert>
          )}
        </Fragment>
      ))}
      {unmapped.length > 0 && (
        <Alert className="border-warning/30 bg-warning/10 text-warning" role="note">
          <p className="font-medium">{t('unmappedTitle')}</p>
          <ul className="mt-1 space-y-0.5 text-sm">
            {/* One row per account and party; two parties may share a name, so the position keeps keys apart. */}
            {unmapped.map((u, index) => (
              <li key={`${index}-${u.accountCode}`}>
                <span className="font-mono">{u.accountCode}</span> {[u.accountName, u.partyName].filter(Boolean).join(', ')}: <Balance value={u.amount} />
              </li>
            ))}
          </ul>
        </Alert>
      )}
      <DataTable scrollFade stickyFirstCol numeric={numericColumns} head={tableHead}>
        {lines.map((line) => {
          const drillable = Boolean(onLineClick && isDrillableStatementLineCode(line.code));
          const isExpanded = drillable && activeLineCode === line.code;
          return (
            // A total adds up the lines above it and stays in place, with the totals' rule over it (#2002).
            <TableRow key={line.code} className={line.total ? `font-medium ${TOTAL_RULE}` : ''}>
              <TableCell className={drillable ? 'p-0 text-foreground' : 'text-foreground'}>
                {drillable ? (
                  <button
                    type="button"
                    className="flex min-h-11 w-full max-w-full items-center justify-between gap-2 px-3 py-2 text-left text-foreground transition-colors motion-reduce:transition-none hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
                    aria-expanded={isExpanded}
                    aria-controls={isExpanded ? drilldownSheetId : undefined}
                    aria-label={t('drilldown.openLineAria', { code: line.code, label: line.label })}
                    data-testid={`statement-row-${statement ?? 'line'}-${line.code}`}
                    onClick={(event) => onLineClick?.(line, event.currentTarget)}
                  >
                    <span className="min-w-0 break-words">{line.label}</span>
                  </button>
                ) : (
                  line.label
                )}
              </TableCell>
              <TableCell className="font-mono text-xs text-muted-foreground">{line.code}</TableCell>
              <TableCell className={NUM}>
                <MoneyText>{f.money(line.amount)}</MoneyText>
              </TableCell>
              {extra.map((column) => {
                const prior = columnAmount(column.amounts, line.code);
                const lineVariance =
                  column.variance?.[line.code] ?? computeFallbackLineVariance(line.amount, prior, bookCurrency);
                return (
                  <Fragment key={column.head}>
                    <TableCell className={NUM}>
                      <MoneyText>{f.money(prior)}</MoneyText>
                    </TableCell>
                    <TableCell
                      className={cn(NUM, varianceAmountToneClass(lineVariance.direction))}
                      data-testid={`statement-delta-vnd-${statement ?? 'line'}-${line.code}`}
                    >
                      <MoneyText>{formatDeltaMoney(lineVariance.deltaVnd, locale, bookCurrency)}</MoneyText>
                    </TableCell>
                    <TableCell className={NUM}>
                      <VariancePctBadge
                        deltaPct={lineVariance.deltaPct}
                        direction={lineVariance.direction}
                        testId={`statement-delta-pct-${statement ?? 'line'}-${line.code}`}
                      />
                    </TableCell>
                  </Fragment>
                );
              })}
            </TableRow>
          );
        })}
      </DataTable>
    </section>
  );
}

// A year's statements as HTKK XML (#920, #967): what the file would get wrong or leave out, said before the download;
// the file is still written, the accountant decides.
function HtkkStatements({ year }: { year: number }) {
  const t = useTranslations('ledger');
  const entity = useChosenEntity();
  const [cashFlow, setCashFlow] = useState<'none' | 'direct'>('none');
  const check = useQuery({
    ...orpc.ledger.statementsHtkkCheck.queryOptions({
      input: { year, legalEntityId: entity.legalEntityId, cashFlowMethod: cashFlow === 'none' ? undefined : cashFlow },
    }),
    enabled: entity.ready,
  });
  const exportXml = useMutation({
    mutationFn: async () => {
      let blob: Blob;
      if (cashFlow === 'direct') {
        const result = await orpc.ledger.statementsHtkkExport.call({ year, legalEntityId: entity.legalEntityId, cashFlowMethod: 'direct' });
        blob = new Blob([result.xml], { type: 'application/xml;charset=utf-8' });
      } else {
        const response = await apiFetch(`/api/export/statements-htkk.xml?${exportQuery({ year: String(year) }, entity.legalEntityId)}`);
        blob = await response.blob();
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = t('htkkFile', { year: String(year), org: getCurrentOrg() ?? 'org' });
      a.click();
      URL.revokeObjectURL(url);
    },
  });
  const warnings = check.data?.warnings ?? [];
  return (
    <section className="space-y-3 rounded-xl border bg-card p-4" aria-label={t('htkkTitle', { year: String(year) })}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold">{t('htkkTitle', { year: String(year) })}</h2>
          <p className="mt-1 max-w-3xl text-xs text-subtle-foreground">{t('htkkIntro')}</p>
        </div>
        <div className="flex flex-wrap items-end gap-3">
          <label className="block text-xs">
            <span className="text-subtle-foreground">{t('htkkCashFlowLabel')}</span>
            <NativeSelect
              aria-label={t('htkkCashFlowLabel')}
              className="mt-1 min-h-11 w-72 max-w-full"
              value={cashFlow}
              onChange={(e) => setCashFlow(e.target.value as 'none' | 'direct')}>
              <NativeSelectOption value="none">{t('htkkCashFlowNone')}</NativeSelectOption>
              <NativeSelectOption value="direct">{t('htkkCashFlowDirect')}</NativeSelectOption>
            </NativeSelect>
          </label>
          <Button className="min-h-11" loading={exportXml.isPending} variant="outline" onClick={() => exportXml.mutate()} disabled={exportXml.isPending || check.isPending}>
            {t('htkkExport')}
          </Button>
        </div>
      </div>
      {cashFlow === 'direct' && (
        <Alert className="border-warning/30 bg-warning/10 text-warning" role="note">
          {t('htkkB03Draft')}
        </Alert>
      )}
      {check.error && <ErrorText>{errorMessage(check.error)}</ErrorText>}
      {warnings.length > 0 && (
        <Alert className="border-warning/30 bg-warning/10 text-warning" role="status">
          <ul className="list-disc space-y-1 pl-4">
            {warnings.map((w) => (
              <li key={w}>{w === 'F01_UNCOVERED' ? t('htkkWarnings.F01_UNCOVERED', { accounts: (check.data?.uncovered ?? []).join(', ') }) : t(`htkkWarnings.${w}`)}</li>
            ))}
          </ul>
        </Alert>
      )}
      {exportXml.error && <ErrorText>{errorMessage(exportXml.error)}</ErrorText>}
    </section>
  );
}

interface B09AccountRow {
  accountCode: string;
  label: string;
  opening: string;
  increase: string;
  decrease: string;
  closing: string;
}

interface B09PartyRow {
  partyId: string | null;
  partyName: string | null;
  partyTaxCode: string | null;
  openingDebit: string;
  openingCredit: string;
  debit: string;
  credit: string;
  closingDebit: string;
  closingCredit: string;
}

interface B09Data {
  cash: { rows: B09AccountRow[]; total: { opening: string; increase: string; decrease: string; closing: string } };
  receivables: { rows: B09PartyRow[]; total: { openingDebit: string; openingCredit: string; debit: string; credit: string; closingDebit: string; closingCredit: string } };
  inventories: { rows: B09AccountRow[]; total: { opening: string; increase: string; decrease: string; closing: string } };
  fixedAssets: { cost: B09AccountRow; accumulatedDepreciation: B09AccountRow; netBookValue: { opening: string; closing: string } };
  payables: { rows: B09PartyRow[]; total: { openingDebit: string; openingCredit: string; debit: string; credit: string; closingDebit: string; closingCredit: string } };
  equity: { rows: B09AccountRow[]; total: { opening: string; increase: string; decrease: string; closing: string } };
}

function B09MovementTable({
  heading,
  rows,
  total,
}: {
  heading: string;
  rows: B09AccountRow[];
  total: { opening: string; increase: string; decrease: string; closing: string };
}) {
  const t = useTranslations('ledger');
  const f = useFormat();
  return (
    <div className="space-y-2">
      <h3 className="text-sm font-medium text-foreground">{heading}</h3>
      <DataTable scrollFade
        stickyFirstCol
        numeric={[2, 3, 4, 5]}
        head={[t('columns.code'), t('columns.item'), t('columns.opening'), t('columns.increase'), t('columns.decrease'), t('columns.closing')]}
        foot={
          <TableRow className={`font-medium ${TOTAL_RULE}`}>
            <TableCell />
            <TableCell className="text-foreground">{t('total')}</TableCell>
            <TableCell className={NUM}>{f.money(total.opening)}</TableCell>
            <TableCell className={NUM}>{f.money(total.increase)}</TableCell>
            <TableCell className={NUM}>{f.money(total.decrease)}</TableCell>
            <TableCell className={NUM}>{f.money(total.closing)}</TableCell>
          </TableRow>
        }>
        {rows.map((r) => (
          <TableRow key={r.accountCode}>
            <TableCell className="font-mono text-xs text-muted-foreground">{r.accountCode}</TableCell>
            <TableCell className="text-foreground">{r.label}</TableCell>
            <TableCell className={NUM}>{f.money(r.opening)}</TableCell>
            <TableCell className={NUM}>{f.money(r.increase)}</TableCell>
            <TableCell className={NUM}>{f.money(r.decrease)}</TableCell>
            <TableCell className={NUM}>{f.money(r.closing)}</TableCell>
          </TableRow>
        ))}
      </DataTable>
    </div>
  );
}

function B09PartyTable({
  heading,
  partyLabel,
  rows,
  total,
}: {
  heading: string;
  partyLabel: string;
  rows: B09PartyRow[];
  total: { openingDebit: string; openingCredit: string; debit: string; credit: string; closingDebit: string; closingCredit: string };
}) {
  const t = useTranslations('ledger');
  const f = useFormat();
  return (
    <div className="ludy-cv-section space-y-2">
      <h3 className="text-sm font-medium text-foreground">{heading}</h3>
      {rows.length === 0 ? (
        <p className="text-xs text-subtle-foreground">{t('partiesEmpty')}</p>
      ) : (
        <DataTable scrollFade
          stickyFirstCol
          numeric={[2, 3, 4, 5, 6, 7]}
          head={[
            t('columns.taxCode'),
            partyLabel,
            t('columns.openingDebit'),
            t('columns.openingCredit'),
            t('columns.debit'),
            t('columns.credit'),
            t('columns.closingDebit'),
            t('columns.closingCredit'),
          ]}
          foot={
            <TableRow className={`font-medium ${TOTAL_RULE}`}>
              <TableCell />
              <TableCell className="text-foreground">{t('total')}</TableCell>
              <TableCell className={NUM}>{f.money(total.openingDebit)}</TableCell>
              <TableCell className={NUM}>{f.money(total.openingCredit)}</TableCell>
              <TableCell className={NUM}>{f.money(total.debit)}</TableCell>
              <TableCell className={NUM}>{f.money(total.credit)}</TableCell>
              <TableCell className={NUM}>{f.money(total.closingDebit)}</TableCell>
              <TableCell className={NUM}>{f.money(total.closingCredit)}</TableCell>
            </TableRow>
          }>
          {rows.map((r) => (
            <TableRow key={r.partyId ?? 'none'}>
              <TableCell className="font-mono text-xs text-muted-foreground">{r.partyTaxCode ?? ''}</TableCell>
              <TableCell className="text-foreground">{r.partyName ?? t('noParty')}</TableCell>
              <TableCell className={NUM}>{f.money(r.openingDebit)}</TableCell>
              <TableCell className={NUM}>{f.money(r.openingCredit)}</TableCell>
              <TableCell className={NUM}>{f.money(r.debit)}</TableCell>
              <TableCell className={NUM}>{f.money(r.credit)}</TableCell>
              <TableCell className={NUM}>{f.money(r.closingDebit)}</TableCell>
              <TableCell className={NUM}>{f.money(r.closingCredit)}</TableCell>
            </TableRow>
          ))}
        </DataTable>
      )}
    </div>
  );
}

function B09NotesSection({ notes, from, to }: { notes: B09Data; from: string; to: string }) {
  const t = useTranslations('ledger');
  const f = useFormat();
  return (
    <section className="space-y-4">
      <h2 className="text-base font-semibold text-foreground">{t('b09Title', { from: f.date(from), to: f.date(to) })}</h2>
      <Alert className="border-warning/30 bg-warning/10 text-warning" role="note">
        {t('b09DraftNotice')}
      </Alert>
      <B09MovementTable heading={t('b09Sections.cash')} rows={notes.cash.rows} total={notes.cash.total} />
      <B09PartyTable heading={t('b09Sections.receivables')} partyLabel={t('columns.customer')} rows={notes.receivables.rows} total={notes.receivables.total} />
      <B09MovementTable heading={t('b09Sections.inventories')} rows={notes.inventories.rows} total={notes.inventories.total} />
      <div className="space-y-2">
        <h3 className="text-sm font-medium text-foreground">{t('b09Sections.fixedAssets')}</h3>
        <DataTable scrollFade
          stickyFirstCol
          numeric={[2, 3, 4, 5]}
          head={[t('columns.code'), t('columns.item'), t('columns.opening'), t('columns.increase'), t('columns.decrease'), t('columns.closing')]}
          foot={
            <TableRow className={`font-medium ${TOTAL_RULE}`}>
              <TableCell />
              <TableCell className="text-foreground">{t('b09Sections.fixedAssetsNbv')}</TableCell>
              <TableCell className={NUM}>{f.money(notes.fixedAssets.netBookValue.opening)}</TableCell>
              <TableCell />
              <TableCell />
              <TableCell className={NUM}>{f.money(notes.fixedAssets.netBookValue.closing)}</TableCell>
            </TableRow>
          }>
          {[notes.fixedAssets.cost, notes.fixedAssets.accumulatedDepreciation].map((r) => (
            <TableRow key={r.accountCode}>
              <TableCell className="font-mono text-xs text-muted-foreground">{r.accountCode}</TableCell>
              <TableCell className="text-foreground">{r.label}</TableCell>
              <TableCell className={NUM}>{f.money(r.opening)}</TableCell>
              <TableCell className={NUM}>{f.money(r.increase)}</TableCell>
              <TableCell className={NUM}>{f.money(r.decrease)}</TableCell>
              <TableCell className={NUM}>{f.money(r.closing)}</TableCell>
            </TableRow>
          ))}
        </DataTable>
      </div>
      <B09PartyTable heading={t('b09Sections.payables')} partyLabel={t('columns.vendor')} rows={notes.payables.rows} total={notes.payables.total} />
      <B09MovementTable heading={t('b09Sections.equity')} rows={notes.equity.rows} total={notes.equity.total} />
    </section>
  );
}

function Statements({
  period,
  isGlobalOrg,
  orgMatchesSlug,
}: {
  period: string;
  isGlobalOrg: boolean;
  orgMatchesSlug: boolean;
}) {
  const t = useTranslations('ledger');
  const tg = useTranslations('globalBooks');
  const f = useFormat();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const entity = useChosenEntity();
  const drilldownSheetId = `statement-drilldown-${useId()}`;
  const drilldownTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [activeDrilldown, setActiveDrilldown] = useState<StatementDrilldownTarget | null>(null);
  const statementYear = Number(period.slice(0, 4));
  const checkTt58 = !isGlobalOrg && entity.ready && Number.isInteger(statementYear) && statementYear >= 2026;
  const tt58Query = useQuery({
    ...orpc.tt58.statements.queryOptions({ input: { year: statementYear, legalEntityId: entity.legalEntityId } }),
    enabled: checkTt58,
  });
  const tt58Active = tt58Query.data?.active === true;
  const query = useQuery({
    ...orpc.ledger.statements.queryOptions({ input: { period, legalEntityId: entity.legalEntityId } }),
    enabled: entity.ready && (!checkTt58 || (!tt58Query.isPending && !tt58Active)),
  });
  const globalEffectiveQuery = useQuery({
    ...orpc.booksRegime.effective.queryOptions({
      input: entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {},
    }),
    enabled: isGlobalOrg && entity.ready && Boolean(query.data) && !query.data?.international,
  });
  const exportXlsx = useMutation({
    mutationFn: async () => {
      const response = await apiFetch(`/api/export/statements.xlsx?${exportQuery({ period }, entity.legalEntityId)}`);
      const url = URL.createObjectURL(await response.blob());
      const a = document.createElement('a');
      a.href = url;
      a.download = query.data?.international
        ? tg('statements.exportFile', { period, org: getCurrentOrg() ?? 'org' })
        : t('statementsFile', { period, org: getCurrentOrg() ?? 'org' });
      a.click();
      URL.revokeObjectURL(url);
    },
  });
  // B02 reads against the same period a year earlier unless the user picks the period before (a month or a quarter).
  const [compare, setCompare] = useState<StatementCompare>('last_year');
  const [intlCompareMode, setIntlCompareMode] = useState<InternationalCompareMode>('both');
  const [pnlBasis, setPnlBasis] = useState<AccountingBasis>('accrual');
  const locale = useLocale();
  const cashPnlQuery = useQuery({
    ...orpc.ledger.cashBasisPnl.queryOptions({ input: { period, legalEntityId: entity.legalEntityId } }),
    enabled: entity.ready && orgMatchesSlug && pnlBasis === 'cash',
  });
  useEffect(() => {
    setCompare('last_year');
    setIntlCompareMode('both');
    setPnlBasis('accrual');
  }, [slug, entity.legalEntityId]);
  useEffect(() => {
    setActiveDrilldown(null);
    drilldownTriggerRef.current = null;
  }, [slug, entity.legalEntityId, period, compare, intlCompareMode, pnlBasis]);

  const basisToggle = (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <SegmentedControl
        value={pnlBasis}
        onValueChange={setPnlBasis}
        size="sm"
        className="pointer-coarse:h-auto"
        aria-label={t('cashBasis.toggleLabel')}
        data-testid="statements-basis-toggle"
      >
        <SegmentedControlItem
          value="accrual"
          className="pointer-coarse:min-h-11"
          data-testid="statements-basis-accrual"
        >
          {t('cashBasis.accrual')}
        </SegmentedControlItem>
        <SegmentedControlItem
          value="cash"
          className="pointer-coarse:min-h-11"
          data-testid="statements-basis-cash"
        >
          {t('cashBasis.cash')}
        </SegmentedControlItem>
      </SegmentedControl>
    </div>
  );

  const cashBasisPanel = pnlBasis === 'cash' ? (
    cashPnlQuery.isPending ? (
      <TableSkeleton columns={2} />
    ) : cashPnlQuery.error ? (
      <LoadError error={cashPnlQuery.error} refetch={cashPnlQuery.refetch} isFetching={cashPnlQuery.isFetching} />
    ) : cashPnlQuery.data ? (
      <div className="space-y-4" data-testid="statements-cash-basis-panel">
        <div className="space-y-1">
          <h3 className="text-base font-semibold text-foreground">
            {t('cashBasis.title', { from: f.date(cashPnlQuery.data.from), to: f.date(cashPnlQuery.data.to) })}
          </h3>
          <p className="text-xs text-subtle-foreground">{t('cashBasis.subtitle')}</p>
        </div>
        <DataTable columns={[{ label: t('cashBasis.lineHead') }, { label: t('cashBasis.amountHead'), align: 'right' }]}>
          {cashPnlQuery.data.lines.map((line) => (
            <TableRow key={line.code} className={line.total ? TOTAL_RULE : undefined} data-testid={`cash-pnl-line-${line.code}`}>
              <TableCell className={line.total ? 'font-semibold text-foreground' : 'text-foreground'}>
                {locale === 'en' ? line.labelEn : line.labelVi}
              </TableCell>
              <TableCell className={cn('text-right tabular-nums whitespace-nowrap', line.total && 'font-semibold')}>
                <MoneyText value={line.amount} />
              </TableCell>
            </TableRow>
          ))}
        </DataTable>
        <CashVsAccrualBridgeCard bridge={cashPnlQuery.data.bridge} activeBasis="cash" className="mt-2" />
      </div>
    ) : null
  ) : null;

  const openDrilldown = (target: StatementDrilldownTarget, trigger: HTMLButtonElement) => {
    if (!orgMatchesSlug) return;
    drilldownTriggerRef.current = trigger;
    setActiveDrilldown(target);
  };

  if (checkTt58 && tt58Query.isPending) return <TableSkeleton columns={4} />;
  if (checkTt58 && tt58Query.error) return <LoadError error={tt58Query.error} refetch={tt58Query.refetch} isFetching={tt58Query.isFetching} />;
  if (tt58Active && tt58Query.data) {
    return (
      <div className="space-y-8">
        <Tt58StatementsPanel data={tt58Query.data} legalEntityId={entity.legalEntityId} />
        <Tt58BooksPanel year={tt58Query.data.year} legalEntityId={entity.legalEntityId} />
      </div>
    );
  }
  if (query.isPending) return <TableSkeleton columns={4} />;
  if (query.error) return <LoadError error={query.error} refetch={query.refetch} isFetching={query.isFetching} />;
  const data = query.data;
  if (!data) return null;
  if (data.international) {
    const intlData = data.international;
    const chosenEntityName =
      entity.entities.find((e) => e.id === entity.legalEntityId)?.name ??
      entity.entities.find((e) => e.isDefault)?.name ??
      getCurrentOrg() ??
      undefined;
    const intlStartOfYear = data.comparison.startOfYear;
    const intlLastYear = data.comparison.lastYear;
    const intlPrevious = data.comparison.previous;
    const intlIsYear = data.period.kind === 'year';
    const intlDrilldownIsCompare =
      intlCompareMode === 'previous' && intlPrevious
        ? {
            from: intlPrevious.from,
            to: intlPrevious.to,
            label: tg('statements.columns.priorPeriod', { period: intlPrevious.period }),
          }
        : intlLastYear
          ? {
              from: intlLastYear.from,
              to: intlLastYear.to,
              label: tg(intlIsYear ? 'statements.columns.priorYear' : 'statements.columns.priorYearPeriod', {
                period: intlLastYear.period,
              }),
            }
          : intlPrevious
            ? {
                from: intlPrevious.from,
                to: intlPrevious.to,
                label: tg('statements.columns.priorPeriod', { period: intlPrevious.period }),
              }
            : null;
    const handleIntlLineClick = (line: InternationalStatementLineClick, trigger: HTMLButtonElement) => {
      if (line.statement === 'b01') {
        openDrilldown(
          {
            statement: 'b01',
            lineCode: line.lineCode,
            lineLabel: line.lineLabel,
            fromDate: data.period.from,
            toDate: data.b01.asOf,
            regime: intlData.regime,
            currency: intlData.currency,
            ...(intlStartOfYear
              ? {
                  compareToDate: intlStartOfYear.asOf,
                  compareLabel: tg('statements.columns.startOfYear', { date: f.date(intlStartOfYear.asOf) }),
                }
              : {}),
          },
          trigger,
        );
      } else {
        openDrilldown(
          {
            statement: 'b02',
            lineCode: line.lineCode,
            lineLabel: line.lineLabel,
            fromDate: data.b02.from,
            toDate: data.b02.to,
            regime: intlData.regime,
            currency: intlData.currency,
            ...(intlDrilldownIsCompare?.from && intlDrilldownIsCompare.to
              ? {
                  compareFromDate: intlDrilldownIsCompare.from,
                  compareToDate: intlDrilldownIsCompare.to,
                  compareLabel: intlDrilldownIsCompare.label,
                }
              : {}),
          },
          trigger,
        );
      }
    };
    return (
      <div className="space-y-6">
        {basisToggle}
        {cashBasisPanel}
        <InternationalStatementsPanel
          international={intlData}
          period={data.period}
          slug={slug}
          orgName={chosenEntityName}
          legalEntityId={entity.legalEntityId}
          orgMatchesSlug={orgMatchesSlug}
          mixedCharts={data.mixedCharts === true}
          comparison={data.comparison}
          cashFlowLastYear={data.b03?.lastYear ?? null}
          variance={data.variance}
          compareMode={intlCompareMode}
          onCompareModeChange={setIntlCompareMode}
          onExportExcel={() => exportXlsx.mutate()}
          isExportingExcel={exportXlsx.isPending}
          exportExcelError={exportXlsx.error ? errorMessage(exportXlsx.error) : null}
          activeDrilldown={
            activeDrilldown && (activeDrilldown.statement === 'b01' || activeDrilldown.statement === 'b02')
              ? { statement: activeDrilldown.statement, lineCode: activeDrilldown.lineCode }
              : null
          }
          drilldownSheetId={drilldownSheetId}
          onLineClick={orgMatchesSlug ? handleIntlLineClick : undefined}
        />
        <StatementDrilldownSheet
          open={orgMatchesSlug && activeDrilldown !== null}
          orgMatchesSlug={orgMatchesSlug}
          onClose={() => setActiveDrilldown(null)}
          slug={slug}
          period={period}
          legalEntityId={entity.legalEntityId}
          target={orgMatchesSlug ? activeDrilldown : null}
          sheetId={drilldownSheetId}
          finalFocus={() => (drilldownTriggerRef.current?.isConnected ? drilldownTriggerRef.current : true)}
        />
      </div>
    );
  }
  if (isGlobalOrg) {
    if (globalEffectiveQuery.isPending) return <TableSkeleton columns={4} />;
    if (globalEffectiveQuery.error) {
      return (
        <LoadError
          error={globalEffectiveQuery.error}
          refetch={globalEffectiveQuery.refetch}
          isFetching={globalEffectiveQuery.isFetching}
        />
      );
    }
    if (globalEffectiveQuery.data?.locked) {
      return (
        <Empty
          title={tg('statements.lockedLegacyTitle')}
          hint={tg('statements.lockedLegacyHint')}
        />
      );
    }
    return (
      <Empty
        title={tg('statements.notConfiguredTitle')}
        hint={tg('statements.notConfiguredHint')}
        action={
          <Link
            to="/$slug/settings/accounting"
            params={{ slug }}
            hash="books-regime"
            className={cn(buttonVariants({ variant: 'outline' }), 'min-h-11')}
            data-testid="intl-statements-setup-link"
          >
            {tg('statements.notConfiguredAction')}
          </Link>
        }
      />
    );
  }
  const { startOfYear } = data.comparison;
  // The forms are B01-DNN and B02-DNN under Circular 133 and B 01-DN and B 02-DN under Circular 99.
  const tt99 = data.regime === 'tt99';
  const form = tt99 ? 'DN' : 'DNN';
  const against = b02Comparison(data.comparison, compare);
  const isYear = data.period.kind === 'year';
  const b01CompareHead = startOfYear ? t('columns.startOfYear', { date: f.date(startOfYear.asOf) }) : undefined;
  const b02CompareHead = against
    ? t(against.kind === 'previous' ? 'columns.previousPeriod' : isYear ? 'columns.lastYear' : 'columns.sameLastYear', { period: against.period })
    : undefined;
  const b03CompareHead = data.b03?.lastYear
    ? t(isYear ? 'columns.lastYear' : 'columns.sameLastYear', { period: data.b03.lastYear.period })
    : undefined;
  const commentaryB02Period =
    data.variance?.topMovers.b02Basis === 'previous'
      ? (data.comparison.previous?.period ?? null)
      : data.variance?.topMovers.b02Basis === 'lastYear'
        ? (data.comparison.lastYear?.period ?? null)
        : null;
  const b02Extra: ExtraColumn[] = against
    ? [
        {
          head: b02CompareHead ?? against.period,
          amounts: against.amounts,
          variance: against.kind === 'previous' ? data.variance?.b02Previous : data.variance?.b02LastYear,
          unmapped: against.unmapped,
        },
      ]
    : [];
  return (
    <div className="space-y-6">
      {basisToggle}
      {cashBasisPanel}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <Alert className="max-w-3xl flex-1 border-warning/30 bg-warning/10 text-warning" role="note">
          {t('statementsDraft')}
        </Alert>
        <Button className="min-h-11" loading={exportXlsx.isPending} variant="outline" onClick={() => exportXlsx.mutate()}>
          {t('statementsExport')}
        </Button>
      </div>
      {exportXlsx.error && <ErrorText>{errorMessage(exportXlsx.error)}</ErrorText>}
      {data.regime === 'tt99' && (
        <Alert className="border-warning/30 bg-warning/10 text-warning" role="note">
          <strong>B01: {t('statementsB01Draft')}.</strong> {t('statementsTt99')}
        </Alert>
      )}
      {data.mixedCharts === true && (
        <Alert className="border-warning/30 bg-warning/10 text-warning" role="status">
          {t('statementsMixedCharts')}
        </Alert>
      )}
      {/^\d{4}$/.test(period) && data.regime !== 'tt99' && <HtkkStatements year={Number(period)} />}
      {!data.b01.balanced && (
        <Alert className="border-warning/30 bg-warning/10 text-warning" role="status">
          {t('statementsUnbalanced', { assets: tt99 ? '280' : '200', sources: tt99 ? '440' : '500' })}
        </Alert>
      )}
      <StatementVarianceCommentaryCard
        period={period}
        legalEntityId={entity.legalEntityId}
        regime={tt99 ? 'tt99' : 'tt133'}
        orgMatchesSlug={orgMatchesSlug}
        b01Balanced={data.b01.balanced}
        compareB02Period={commentaryB02Period}
        compareB01AsOf={startOfYear?.asOf ?? null}
        variance={data.variance}
      />
      <StatementTable
        statement="b01"
        title={t('b01Title', { form, date: f.date(data.b01.asOf) })}
        amountHead={t('columns.endOfPeriod')}
        extra={
          startOfYear
            ? [
                {
                  head: b01CompareHead ?? startOfYear.asOf,
                  amounts: startOfYear.amounts,
                  variance: data.variance?.b01StartOfYear,
                  balanced: startOfYear.balanced,
                  unmapped: startOfYear.unmapped,
                },
              ]
            : []
        }
        lines={data.b01.lines}
        unmapped={data.b01.unmapped}
        totals={tt99 ? { assets: '280', sources: '440' } : { assets: '200', sources: '500' }}
        activeLineCode={activeDrilldown?.statement === 'b01' ? activeDrilldown.lineCode : null}
        drilldownSheetId={drilldownSheetId}
        onLineClick={(line, trigger) =>
          openDrilldown(
            {
              statement: 'b01',
              lineCode: line.code,
              lineLabel: line.label,
              fromDate: data.period.from,
              toDate: data.b01.asOf,
              ...(startOfYear ? { compareToDate: startOfYear.asOf, compareLabel: b01CompareHead } : {}),
            },
            trigger,
          )
        }
      />
      <StatementTable
        statement="b02"
        title={t('b02Title', { form, from: f.date(data.b02.from), to: f.date(data.b02.to) })}
        control={
          data.comparison.previous && (
            <label className="block text-xs">
              <span className="text-subtle-foreground">{t('compareWith')}</span>
              <NativeSelect aria-label={t('compareWith')} className="mt-1 min-h-11 w-56 max-w-full" value={compare} onChange={(e) => setCompare(e.target.value as StatementCompare)}>
                <NativeSelectOption value="last_year">{t('compareLastYear')}</NativeSelectOption>
                <NativeSelectOption value="previous">{t('comparePrevious')}</NativeSelectOption>
              </NativeSelect>
            </label>
          )
        }
        amountHead={t(isYear ? 'columns.thisYear' : 'columns.thisPeriod')}
        extra={b02Extra}
        lines={data.b02.lines}
        unmapped={data.b02.unmapped}
        activeLineCode={activeDrilldown?.statement === 'b02' ? activeDrilldown.lineCode : null}
        drilldownSheetId={drilldownSheetId}
        onLineClick={(line, trigger) =>
          openDrilldown(
            {
              statement: 'b02',
              lineCode: line.code,
              lineLabel: line.label,
              fromDate: data.b02.from,
              toDate: data.b02.to,
              ...(against?.from && against.to
                ? { compareFromDate: against.from, compareToDate: against.to, compareLabel: b02CompareHead }
                : {}),
            },
            trigger,
          )
        }
      />
      {data.b03 && (
        <div className="space-y-3">
          <Alert className="border-warning/30 bg-warning/10 text-warning" role="note">
            {t('b03DraftNotice')}
          </Alert>
          <StatementTable
            statement="b03"
            title={t('b03Title', { from: f.date(data.b03.from), to: f.date(data.b03.to) })}
            amountHead={t(isYear ? 'columns.thisYear' : 'columns.thisPeriod')}
            extra={
              data.b03.lastYear
                ? [
                    {
                      head: b03CompareHead ?? data.b03.lastYear.period,
                      amounts: data.b03.lastYear.amounts,
                      variance: data.variance?.b03LastYear,
                      unmapped: 0,
                    },
                  ]
                : []
            }
            lines={data.b03.lines}
            unmapped={[]}
            activeLineCode={activeDrilldown?.statement === 'b03' ? activeDrilldown.lineCode : null}
            drilldownSheetId={drilldownSheetId}
            onLineClick={(line, trigger) =>
              openDrilldown(
                {
                  statement: 'b03',
                  lineCode: line.code,
                  lineLabel: line.label,
                  fromDate: data.b03!.from,
                  toDate: data.b03!.to,
                  ...(data.b03?.lastYear
                    ? {
                        compareFromDate: data.b03.lastYear.from,
                        compareToDate: data.b03.lastYear.to,
                        compareLabel: b03CompareHead,
                      }
                    : {}),
                },
                trigger,
              )
            }
          />
        </div>
      )}
      {data.b09 && <B09NotesSection notes={data.b09} from={data.b02.from} to={data.b02.to} />}
      <StatementDrilldownSheet
        open={orgMatchesSlug && activeDrilldown !== null}
        orgMatchesSlug={orgMatchesSlug}
        onClose={() => setActiveDrilldown(null)}
        slug={slug}
        period={period}
        legalEntityId={entity.legalEntityId}
        target={orgMatchesSlug ? activeDrilldown : null}
        sheetId={drilldownSheetId}
        finalFocus={() => (drilldownTriggerRef.current?.isConnected ? drilldownTriggerRef.current : true)}
      />
    </div>
  );
}

export function LedgerPage() {
  const t = useTranslations('ledger');
  const f = useFormat();
  const bookCurrency = useOrgCurrency();
  const { slug } = useParams({ strict: false }) as { slug: string };
  // The period, tab and account live in the address (#1513), so a reload or a shared link keeps them and Back returns
  // to the previous one; a default is left out.
  const search: LedgerSearch = useSearch({ strict: false });
  const navigate = useNavigate();
  const setSearch = (next: Parameters<typeof withSearch<LedgerSearch>>[1]) => void navigate({ to: '/$slug/ledger', params: { slug }, search: withSearch(search, next) });
  // Every report and download of the page is for the entity chosen in the shell (#1280).
  const entity = useChosenEntity();
  const org = useQuery(orpc.org.get.queryOptions());
  const orgMatchesSlug = org.data?.slug === slug;
  const isGlobalOrg = orgMatchesSlug && isGlobalPack(org.data);
  const canExportCsv = !org.isPending && orgMatchesSlug;
  const canConfirm = orgMatchesSlug && (org.data?.role === 'owner' || org.data?.role === 'admin' || org.data?.role === 'member');
  const taxProfile = useQuery(orpc.org.taxProfile.queryOptions());
  const fyEndMonth = effectiveFiscalYearEndMonth(entity.entities, entity.legalEntityId, taxProfile.data?.fiscalYearEndMonth);
  const chosenEntity = entity.entities.find((e) => e.id === entity.legalEntityId) ?? entity.entities.find((e) => e.isDefault) ?? entity.entities[0];
  const profileFy = chosenEntity?.kind === 'household' ? 12 : taxProfile.data?.fiscalYearEndMonth;
  const defaultKey = ledgerPeriodKey(defaultLedgerPeriod());
  const choice = (search.period ? ledgerChoiceOf(search.period, undefined, profileFy) : null) ?? defaultLedgerPeriod();
  const setChoice = (next: LedgerPeriodChoice) => {
    const key = ledgerPeriodKey(next);
    setSearch({ period: key === defaultKey ? undefined : key });
  };
  const years = choice.kind === 'year' ? ledgerYearOptions(undefined, fyEndMonth) : yearOptions();
  const visibleLedgerTabs = LEDGER_TABS;
  const tab: LedgerTab = search.report ?? 'trialBalance';
  const setTab = (next: LedgerTab) => setSearch({ report: next === 'trialBalance' ? undefined : next });
  const picked = search.account ?? null;
  const setPicked = (account: string) => setSearch({ account });
  const period = ledgerPeriodKey(choice);
  const report = useQuery({ ...orpc.ledger.period.queryOptions({ input: { period, legalEntityId: entity.legalEntityId } }), enabled: entity.ready && tab !== 'statements' });
  const data = report.data;
  // The trial balance, general ledger and party tabs wait for this report. The statements tab runs its own query, so a
  // period too large for the ledger report (PERIOD_TOO_LARGE) still gets its statements.
  const reportStatus = report.isPending ? <TableSkeleton columns={8} rows={8} /> : report.error ? <LoadError error={report.error} refetch={report.refetch} isFetching={report.isFetching} /> : null;
  const rows = data?.trialBalance.rows ?? EMPTY_TB_ROWS;
  // The account the general ledger shows: the one picked if the period has it, else the first one.
  const account = rows.find((r) => r.accountCode === picked)?.accountCode ?? rows[0]?.accountCode ?? null;

  // Local filter & CSV export state for Trial Balance and Parties tabs (#12346).
  const [tbSearch, setTbSearch] = useState('');
  const [tbClass, setTbClass] = useState<TrialBalanceClassFilter>('all');
  const [tbHideZero, setTbHideZero] = useState(false);
  const [tbExportedCount, setTbExportedCount] = useState<number | null>(null);
  const [partiesSearch, setPartiesSearch] = useState('');
  const [partiesExportedCount, setPartiesExportedCount] = useState<number | null>(null);

  // Reset all local filter and export states on org or legal-entity switch to guarantee tenancy isolation.
  useEffect(() => {
    setTbSearch('');
    setTbClass('all');
    setTbHideZero(false);
    setTbExportedCount(null);
    setPartiesSearch('');
    setPartiesExportedCount(null);
  }, [slug, entity.legalEntityId]);

  useEffect(() => {
    setTbExportedCount(null);
    setPartiesExportedCount(null);
  }, [period]);

  const chartStyle = useMemo(
    () => detectLedgerChartStyle(rows, isGlobalOrg ? 'global' : 'vn'),
    [rows, isGlobalOrg],
  );
  const tbHasActiveFilters = tbSearch.trim() !== '' || tbClass !== 'all' || tbHideZero;
  const filteredTbRows = useMemo(
    () =>
      filterTrialBalanceRows(rows, {
        query: tbSearch,
        accountClass: tbClass,
        hideZero: tbHideZero,
        style: chartStyle,
      }),
    [rows, tbSearch, tbClass, tbHideZero, chartStyle],
  );
  const tbClassCounts = useMemo(
    () =>
      countTrialBalanceByClass(rows, {
        query: tbSearch,
        hideZero: tbHideZero,
        style: chartStyle,
      }),
    [rows, tbSearch, tbHideZero, chartStyle],
  );
  const displayedTbTotals = useMemo(() => {
    if (!tbHasActiveFilters && data) return data.trialBalance.totals;
    return summarizeTrialBalanceTotals(filteredTbRows, rows);
  }, [tbHasActiveFilters, data, filteredTbRows, rows]);

  const arAccountCode = data?.receivables.accountCode || (isGlobalOrg ? '1100' : '131');
  const apAccountCode = data?.payables.accountCode || (isGlobalOrg ? '2000' : '331');
  const partiesHasActiveFilters = partiesSearch.trim() !== '';
  const noPartyLabel = t('noParty');
  const filteredReceivablesRows = useMemo(
    () => filterPartyRows(data?.receivables.rows ?? [], partiesSearch, noPartyLabel),
    [data?.receivables.rows, partiesSearch, noPartyLabel],
  );
  const filteredPayablesRows = useMemo(
    () => filterPartyRows(data?.payables.rows ?? [], partiesSearch, noPartyLabel),
    [data?.payables.rows, partiesSearch, noPartyLabel],
  );
  const filteredReceivablesLedger: PartyLedger = useMemo(
    () => ({
      rows: filteredReceivablesRows,
      totals: partiesHasActiveFilters
        ? summarizePartyTotals(filteredReceivablesRows)
        : (data?.receivables.totals ?? ZERO_PARTY_TOTALS),
    }),
    [filteredReceivablesRows, partiesHasActiveFilters, data?.receivables.totals],
  );
  const filteredPayablesLedger: PartyLedger = useMemo(
    () => ({
      rows: filteredPayablesRows,
      totals: partiesHasActiveFilters
        ? summarizePartyTotals(filteredPayablesRows)
        : (data?.payables.totals ?? ZERO_PARTY_TOTALS),
    }),
    [filteredPayablesRows, partiesHasActiveFilters, data?.payables.totals],
  );
  const totalPartiesCount = (data?.receivables.rows.length ?? 0) + (data?.payables.rows.length ?? 0);
  const filteredPartiesCount = filteredReceivablesRows.length + filteredPayablesRows.length;

  function resetTbFilters() {
    setTbSearch('');
    setTbClass('all');
    setTbHideZero(false);
    setTbExportedCount(null);
  }

  function resetPartiesFilters() {
    setPartiesSearch('');
    setPartiesExportedCount(null);
  }

  function handleExportTrialBalanceCsv() {
    if (!canExportCsv || !data || filteredTbRows.length === 0) return;
    const csv = buildTrialBalanceCsv(filteredTbRows, displayedTbTotals, bookCurrency, {
      headers: {
        code: t('columns.code'),
        name: t('columns.name'),
        level: t('columns.level'),
        openingDebit: t('columns.openingDebit'),
        openingCredit: t('columns.openingCredit'),
        debit: t('columns.debit'),
        credit: t('columns.credit'),
        closingDebit: t('columns.closingDebit'),
        closingCredit: t('columns.closingCredit'),
        currency: t('columns.currency'),
      },
      total: tbHasActiveFilters ? t('filters.filteredTotal') : t('total'),
    });
    const filename = trialBalanceCsvFilename({
      orgSlug: slug,
      period,
      accountClass: tbClass,
      hideZero: tbHideZero,
    });
    if (downloadLedgerCsv(filename, csv)) {
      setTbExportedCount(filteredTbRows.length);
    }
  }

  function handleExportPartiesCsv() {
    if (!canExportCsv || !data || filteredPartiesCount === 0) return;
    const csv = buildPartiesCsv(
      [
        { side: 'receivable', accountCode: arAccountCode, rows: filteredReceivablesRows },
        { side: 'payable', accountCode: apAccountCode, rows: filteredPayablesRows },
      ],
      bookCurrency,
      {
        headers: {
          type: t('columns.type'),
          account: t('columns.lineAccount'),
          taxCode: isGlobalOrg ? t('columns.taxId') : t('columns.taxCode'),
          party: t('columns.party'),
          opening: t('columns.opening'),
          increase: t('columns.increase'),
          decrease: t('columns.decrease'),
          closing: t('columns.closing'),
          currency: t('columns.currency'),
        },
        receivableType: t('csv.receivableType'),
        payableType: t('csv.payableType'),
        noParty: t('noParty'),
      },
    );
    const filename = partiesCsvFilename({ orgSlug: slug, period });
    if (downloadLedgerCsv(filename, csv)) {
      setPartiesExportedCount(filteredPartiesCount);
    }
  }

  const exportXlsx = useMutation({
    mutationFn: async () => {
      const response = await apiFetch(`/api/export/ledger.xlsx?${exportQuery({ period }, entity.legalEntityId)}`);
      const url = URL.createObjectURL(await response.blob());
      const a = document.createElement('a');
      a.href = url;
      a.download = t('exportFile', { period, org: getCurrentOrg() ?? 'org' });
      a.click();
      URL.revokeObjectURL(url);
    },
  });

  const indexes = choice.kind === 'month' ? Array.from({ length: 12 }, (_, i) => i + 1) : [1, 2, 3, 4];

  return (
    <PageCanvas>
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        info={t('subtitleInfo')}
        actions={
          <Button loading={exportXlsx.isPending} size="lg" className="min-h-11 md:min-h-10" onClick={() => exportXlsx.mutate()} disabled={exportXlsx.isPending || !data || !canExportCsv}>
            {t('export')}
          </Button>
        }
      />
      <div className="mb-4 flex flex-wrap items-end gap-3 accounting-sticky-filter bg-background pb-3 pt-2">
        <label className="text-xs">
          <span className="text-subtle-foreground">{t('kind')}</span>
          <NativeSelect
            aria-label={t('kind')}
            className="mt-1 w-32"
            value={choice.kind}
            onChange={(e) => setChoice(switchLedgerKind(choice, e.target.value as LedgerPeriodKind, fyEndMonth, new Date()))}>
            <NativeSelectOption value="month">{t('month')}</NativeSelectOption>
            <NativeSelectOption value="quarter">{t('quarter')}</NativeSelectOption>
            <NativeSelectOption value="year">{t('year')}</NativeSelectOption>
          </NativeSelect>
        </label>
        {choice.kind !== 'year' && (
          <label className="text-xs">
            <span className="text-subtle-foreground">{choice.kind === 'month' ? t('month') : t('quarter')}</span>
            <NativeSelect
              aria-label={choice.kind === 'month' ? t('month') : t('quarter')}
              className="mt-1 w-28"
              value={choice.index}
              onChange={(e) => setChoice({ ...choice, index: Number(e.target.value) })}>
              {indexes.map((n) => (
                <NativeSelectOption key={n} value={n}>
                  {choice.kind === 'month' ? t('monthOption', { n: String(n) }) : t('quarterOption', { n: String(n) })}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </label>
        )}
        <label className="text-xs">
          <span className="text-subtle-foreground">{t('year')}</span>
          <NativeSelect aria-label={t('year')} className="mt-1 w-28" value={choice.year} onChange={(e) => setChoice({ ...choice, year: Number(e.target.value) })}>
            {years.map((y) => (
              <NativeSelectOption key={y} value={y}>
                {y}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </label>
        {data && <p role="status" aria-live="polite" className="pb-1.5 text-sm text-muted-foreground">{t('range', { from: f.date(data.period.from), to: f.date(data.period.to) })}</p>}
      </div>
      {exportXlsx.error && (
        <div className="mb-4">
          <ErrorText>{errorMessage(exportXlsx.error)}</ErrorText>
        </div>
      )}
      <Tabs className="gap-4" value={tab} onValueChange={(value) => setTab(value as LedgerTab)}>
        {/* Four tabs are wider than a phone: the row scrolls inside its own box instead of the page (issue #615), with
            room below for the active tab's underline. */}
        <div className="-mb-1 overflow-x-auto pb-1">
          <TabsList variant="line" className="w-max min-w-full justify-start border-b">
            {visibleLedgerTabs.map((id) => (
              <TabsTrigger key={id} value={id} className="flex-none px-3">
                {t(`tabs.${id}`)}
              </TabsTrigger>
            ))}
          </TabsList>
        </div>
        <TabsContent value="trialBalance" className="accounting-below-fold accounting-entry-reveal mt-4">
          {data ? (
            <>
              {!data.trialBalance.balanced && (
                <div className="mb-4">
                  <Notice>{t('unbalanced')}</Notice>
                </div>
              )}
              {rows.length === 0 ? (
                <LedgerEmpty />
              ) : (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-3" data-testid="tb-filter-toolbar">
                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-3">
                      <div className="w-full max-w-sm">
                        <Input
                          type="search"
                          className="min-h-11 md:min-h-9"
                          aria-label={t('filters.tbSearchLabel')}
                          placeholder={isGlobalOrg ? t('filters.tbSearchPlaceholderGlobal') : t('filters.tbSearchPlaceholder')}
                          maxLength={120}
                          value={tbSearch}
                          onChange={(e) => {
                            setTbSearch(e.target.value);
                            setTbExportedCount(null);
                          }}
                          data-testid="tb-search-input"
                        />
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant={tbHideZero ? 'secondary' : 'outline'}
                        aria-pressed={tbHideZero}
                        className="min-h-11 md:min-h-9"
                        onClick={() => {
                          setTbHideZero((prev) => !prev);
                          setTbExportedCount(null);
                        }}
                        data-testid="tb-hide-zero-toggle"
                      >
                        {t('filters.hideZero')}
                      </Button>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {tbHasActiveFilters && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="min-h-11 md:min-h-9"
                          onClick={resetTbFilters}
                          data-testid="tb-reset-filters"
                        >
                          {t('filters.reset')}
                        </Button>
                      )}
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11 md:min-h-9"
                        disabled={!canExportCsv || filteredTbRows.length === 0}
                        aria-label={t('csv.exportTrialBalanceAria', { count: String(filteredTbRows.length) })}
                        onClick={handleExportTrialBalanceCsv}
                        data-testid="tb-export-csv"
                      >
                        {t('csv.exportButton')}
                      </Button>
                    </div>
                  </div>
                  <div
                    className="flex flex-wrap items-center gap-1.5"
                    role="group"
                    aria-label={t('filters.classGroupLabel')}
                    data-testid="tb-class-filters"
                  >
                    {TRIAL_BALANCE_CLASS_FILTERS.map((choiceClass) => {
                      const active = tbClass === choiceClass;
                      return (
                        <Button
                          key={choiceClass}
                          type="button"
                          size="sm"
                          variant={active ? 'default' : 'outline'}
                          aria-pressed={active}
                          className="gap-1.5 min-h-11 md:min-h-9"
                          onClick={() => {
                            setTbClass(choiceClass);
                            setTbExportedCount(null);
                          }}
                          data-testid={`tb-class-${choiceClass}`}
                        >
                          <span>{t(`filters.classes.${choiceClass}`)}</span>
                          <span
                            className={cn(
                              'inline-flex min-w-5 items-center justify-center rounded-full px-1.5 py-0.5 font-mono text-xs leading-none tabular-nums',
                              active ? 'bg-primary-foreground/20 text-primary-foreground' : 'bg-muted text-muted-foreground',
                            )}
                            data-testid={`tb-class-count-${choiceClass}`}
                          >
                            {String(tbClassCounts[choiceClass])}
                          </span>
                        </Button>
                      );
                    })}
                  </div>
                  <p className="text-xs text-subtle-foreground" role="status" aria-live="polite" data-testid="tb-filter-status">
                    {tbExportedCount !== null
                      ? t('csv.exportedTrialBalance', { count: String(tbExportedCount) })
                      : t('filters.tbShowing', { shown: String(filteredTbRows.length), total: String(rows.length) })}
                  </p>
                  {filteredTbRows.length === 0 ? (
                    <Empty
                      compact
                      title={t('filters.tbNoMatchTitle')}
                      hint={t('filters.tbNoMatchHint')}
                      action={
                        <Button
                          type="button"
                          variant="outline"
                          className="min-h-11"
                          onClick={resetTbFilters}
                          data-testid="tb-empty-reset"
                        >
                          {t('filters.reset')}
                        </Button>
                      }
                    />
                  ) : (
                    <div className="accounting-table-region">
                      <DataTable scrollFade
                        stickyFirstCol
                        numeric={[2, 3, 4, 5, 6, 7]}
                        head={[
                          t('columns.code'),
                          t('columns.name'),
                          t('columns.openingDebit'),
                          t('columns.openingCredit'),
                          t('columns.debit'),
                          t('columns.credit'),
                          t('columns.closingDebit'),
                          t('columns.closingCredit'),
                        ]}
                        foot={
                          <TableRow className="font-semibold">
                            <TableCell />
                            <TableCell className="text-foreground">{tbHasActiveFilters ? t('filters.filteredTotal') : t('total')}</TableCell>
                            <TableCell className={NUM}>{f.money(displayedTbTotals.openingDebit)}</TableCell>
                            <TableCell className={NUM}>{f.money(displayedTbTotals.openingCredit)}</TableCell>
                            <TableCell className={NUM}>{f.money(displayedTbTotals.debit)}</TableCell>
                            <TableCell className={NUM}>{f.money(displayedTbTotals.credit)}</TableCell>
                            <TableCell className={NUM}>{f.money(displayedTbTotals.closingDebit)}</TableCell>
                            <TableCell className={NUM}>{f.money(displayedTbTotals.closingCredit)}</TableCell>
                          </TableRow>
                        }>
                        {filteredTbRows.map((row) => (
                          <TableRow key={row.accountCode} className={row.level === 0 ? 'font-medium' : ''}>
                            <TableCell className="font-mono text-xs text-foreground">
                              {/* The account's own lines in the same period: the tab and the account are in the address, so Back returns here. */}
                              <button
                                type="button"
                                className="inline-flex min-h-11 items-center rounded-sm text-link underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                aria-label={t('openAccountLedger', { code: row.accountCode })}
                                onClick={() => setSearch({ report: 'generalLedger', account: row.accountCode })}
                              >
                                {row.accountCode}
                              </button>
                            </TableCell>
                            <TableCell className="text-foreground" style={{ paddingLeft: `${0.75 + row.level * 1.25}rem` }}>
                              {row.accountName}
                            </TableCell>
                            <TableCell className={NUM}>{f.money(row.openingDebit)}</TableCell>
                            <TableCell className={NUM}>{f.money(row.openingCredit)}</TableCell>
                            <TableCell className={NUM}>{f.money(row.debit)}</TableCell>
                            <TableCell className={NUM}>{f.money(row.credit)}</TableCell>
                            <TableCell className={NUM}>{f.money(row.closingDebit)}</TableCell>
                            <TableCell className={NUM}>{f.money(row.closingCredit)}</TableCell>
                          </TableRow>
                        ))}
                      </DataTable>
                    </div>
                  )}
                </div>
              )}
            </>
          ) : (
            reportStatus
          )}
        </TabsContent>
        <TabsContent value="generalLedger" className="accounting-below-fold accounting-entry-reveal mt-4">
          {data ? (
            <>
              {account === null ? (
                <LedgerEmpty />
              ) : (
                <div className="space-y-4">
                  <label className="block text-xs">
                    <span className="text-subtle-foreground">{t('account')}</span>
                    <NativeSelect aria-label={t('account')} className="mt-1 min-h-11 w-96 max-w-full md:min-h-9" value={account} onChange={(e) => setPicked(e.target.value)}>
                      {rows.map((row) => (
                        <NativeSelectOption key={row.accountCode} value={row.accountCode}>
                          {`${' '.repeat(row.level * 4)}${row.accountCode} ${row.accountName}`}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </label>
                  <AccountLedger
                    period={period}
                    accountCode={account}
                    slug={slug}
                    canExportCsv={canExportCsv}
                    bookCurrency={bookCurrency}
                  />
                </div>
              )}
            </>
          ) : (
            reportStatus
          )}
        </TabsContent>
        <TabsContent value="parties" className="accounting-below-fold accounting-entry-reveal mt-4">
          {data ? (
            <>
              <div className="space-y-6">
                <div className="space-y-2" data-testid="parties-filter-toolbar">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="w-full max-w-sm">
                      <Input
                        type="search"
                        className="min-h-11 md:min-h-9"
                        aria-label={t('filters.partiesSearchLabel')}
                        placeholder={isGlobalOrg ? t('filters.partiesSearchPlaceholderGlobal') : t('filters.partiesSearchPlaceholder')}
                        maxLength={120}
                        value={partiesSearch}
                        onChange={(e) => {
                          setPartiesSearch(e.target.value);
                          setPartiesExportedCount(null);
                        }}
                        data-testid="parties-search-input"
                      />
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {partiesHasActiveFilters && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="min-h-11 md:min-h-9"
                          onClick={resetPartiesFilters}
                          data-testid="parties-reset-filters"
                        >
                          {t('filters.reset')}
                        </Button>
                      )}
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11 md:min-h-9"
                        disabled={!canExportCsv || filteredPartiesCount === 0}
                        aria-label={t('csv.exportPartiesAria', { count: String(filteredPartiesCount) })}
                        onClick={handleExportPartiesCsv}
                        data-testid="parties-export-csv"
                      >
                        {t('csv.exportButton')}
                      </Button>
                    </div>
                  </div>
                  <p className="text-xs text-subtle-foreground" role="status" aria-live="polite" data-testid="parties-filter-status">
                    {partiesExportedCount !== null
                      ? t('csv.exportedParties', { count: String(partiesExportedCount) })
                      : t('filters.partiesShowing', { shown: String(filteredPartiesCount), total: String(totalPartiesCount) })}
                  </p>
                </div>
                <section>
                  <h2 className="mb-2 text-base font-semibold text-foreground">
                    {isGlobalOrg ? t('receivablesTitleGlobal', { code: arAccountCode }) : t('receivablesTitle')}
                  </h2>
                  <PartyTable
                    ledger={filteredReceivablesLedger}
                    partyLabel={t('columns.customer')}
                    accountCode={arAccountCode}
                    isGlobalOrg={isGlobalOrg}
                    customers
                    canConfirm={canConfirm}
                    isFiltered={partiesHasActiveFilters}
                    onResetFilters={resetPartiesFilters}
                    periodFrom={data.period.from}
                    periodTo={data.period.to}
                    legalEntityId={entity.legalEntityId}
                  />
                </section>
                <section>
                  <h2 className="mb-2 text-base font-semibold text-foreground">
                    {isGlobalOrg ? t('payablesTitleGlobal', { code: apAccountCode }) : t('payablesTitle')}
                  </h2>
                  <PartyTable
                    ledger={filteredPayablesLedger}
                    partyLabel={t('columns.vendor')}
                    accountCode={apAccountCode}
                    isGlobalOrg={isGlobalOrg}
                    canConfirm={canConfirm}
                    isFiltered={partiesHasActiveFilters}
                    onResetFilters={resetPartiesFilters}
                    periodFrom={data.period.from}
                    periodTo={data.period.to}
                    legalEntityId={entity.legalEntityId}
                  />
                </section>
                <p className="text-xs text-subtle-foreground">
                  {isGlobalOrg ? t('partiesNoteGlobal', { ar: arAccountCode, ap: apAccountCode }) : t('partiesNote')}
                </p>
              </div>
            </>
          ) : (
            reportStatus
          )}
        </TabsContent>
        <TabsContent value="statements" className="accounting-below-fold accounting-entry-reveal mt-4">
          <Statements period={period} isGlobalOrg={isGlobalOrg} orgMatchesSlug={orgMatchesSlug} />
        </TabsContent>
        {/* Locking a month and archiving a year are the end of a period, not a report (#3602): their own tab, so a lock is not a card under the trial balance. */}
        <TabsContent value="closing" className="accounting-below-fold accounting-entry-reveal mt-4">
          <section aria-labelledby="ledger-closing">
            <h2 id="ledger-closing" className="mb-3 text-sm font-semibold">
              {t('closingTitle')}
            </h2>
            <PeriodLockPanel />
            <YearArchivePanel />
          </section>
        </TabsContent>
      </Tabs>
    </PageCanvas>
  );
}
