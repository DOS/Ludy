// SPDX-License-Identifier: AGPL-3.0-only
// Projects & Contracts P&L tab inside Costing Hub (/$slug/accounting/costing, Wave 29-3, Refs #13188).
// Displays GL-reconciled Project/Contract/Department P&L (Month / Quarter / YTD) from
// finance.costing.project_pnl with tie-out to Income Statement / B02-DNN, Ledger drilldowns,
// and responsive 1440px / 375px layout. Works 100% with AI off.
import { Link } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import {
  COST_OBJECT_KINDS,
  COSTING_PROJECT_PNL_PERIOD_KINDS,
  isInternationalRegime,
  type CostObjectKind,
  type CostingMarginStatusOut,
  type CostingProjectPnlBucketOut,
  type CostingProjectPnlPeriodKind,
  type CostingProjectPnlReportOut,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { Empty, MoneyText, TableSkeleton } from '../ui.tsx';
import { formatMoney } from '../../lib/format.ts';
import { ledgerDrilldownPeriod } from '../../lib/costing-project-pnl.ts';

function statusBadgeVariant(status: CostingMarginStatusOut): 'destructive' | 'warning' | 'success' | 'outline' {
  if (status === 'loss') return 'destructive';
  if (status === 'thin') return 'warning';
  if (status === 'healthy') return 'success';
  return 'outline';
}

export function CostingProjectPnlControls({
  periodKind,
  onPeriodKindChange,
  quarter,
  quarterOptions,
  onQuarterChange,
  kindFilter,
  onKindFilterChange,
}: {
  periodKind: CostingProjectPnlPeriodKind;
  onPeriodKindChange: (next: CostingProjectPnlPeriodKind) => void;
  quarter: string;
  quarterOptions: readonly string[];
  onQuarterChange: (next: string) => void;
  kindFilter: 'all' | CostObjectKind;
  onKindFilterChange: (next: 'all' | CostObjectKind) => void;
}) {
  const t = useTranslations('financeCosting');
  return (
    <div className="flex flex-wrap items-center gap-2" data-testid="costing-projects-controls">
      <div
        className="flex flex-wrap items-center gap-1"
        role="group"
        aria-label={t('projects.periodKindLabel')}
      >
        {COSTING_PROJECT_PNL_PERIOD_KINDS.map((pk) => (
          <Button
            key={pk}
            type="button"
            variant={periodKind === pk ? 'secondary' : 'outline'}
            size="sm"
            className="min-h-11 pointer-coarse:min-h-11"
            aria-pressed={periodKind === pk}
            data-testid={`costing-projects-period-${pk}`}
            onClick={() => onPeriodKindChange(pk)}
          >
            {t(`projects.periodKinds.${pk}`)}
          </Button>
        ))}
      </div>

      {periodKind === 'quarter' && (
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <span className="whitespace-nowrap">{t('projects.quarterLabel')}</span>
          <NativeSelect
            className="w-36 min-h-11 pointer-coarse:min-h-11 [&_select]:min-h-11 [&_select]:pointer-coarse:min-h-11"
            value={quarter}
            data-testid="costing-projects-quarter-select"
            onChange={(e) => onQuarterChange(e.target.value)}
          >
            {quarterOptions.map((q) => (
              <NativeSelectOption key={q} value={q}>
                {q}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </label>
      )}

      <div
        className="flex flex-wrap items-center gap-1"
        role="group"
        aria-label={t('projects.kindFilterLabel')}
      >
        <Button
          type="button"
          variant={kindFilter === 'all' ? 'secondary' : 'ghost'}
          size="sm"
          className="min-h-11 pointer-coarse:min-h-11"
          aria-pressed={kindFilter === 'all'}
          data-testid="costing-projects-kind-all"
          onClick={() => onKindFilterChange('all')}
        >
          {t('projects.kindFilters.all')}
        </Button>
        {COST_OBJECT_KINDS.map((k) => (
          <Button
            key={k}
            type="button"
            variant={kindFilter === k ? 'secondary' : 'ghost'}
            size="sm"
            className="min-h-11 pointer-coarse:min-h-11"
            aria-pressed={kindFilter === k}
            data-testid={`costing-projects-kind-${k}`}
            onClick={() => onKindFilterChange(k)}
          >
            {t(`projects.kindFilters.${k}`)}
          </Button>
        ))}
      </div>
    </div>
  );
}

export function CostingProjectPnlTab({
  slug,
  report,
  filteredRows,
  loading,
  isError,
  locale,
  effectiveCurrency,
  hasActiveFilters,
  hasKindFilter = false,
  onResetFilters,
}: {
  slug: string | undefined;
  report: CostingProjectPnlReportOut | undefined;
  filteredRows: readonly CostingProjectPnlBucketOut[];
  loading: boolean;
  isError: boolean;
  locale: 'vi' | 'en';
  effectiveCurrency: string;
  hasActiveFilters: boolean;
  hasKindFilter?: boolean | undefined;
  onResetFilters: () => void;
}) {
  const t = useTranslations('financeCosting');

  if (loading && !report) {
    return (
      <div data-testid="costing-projects-skeleton">
        <TableSkeleton columns={9} rows={6} rowClassName="min-h-11 py-2" />
      </div>
    );
  }
  if (isError || !report) return null;

  const isIntl = isInternationalRegime(report.regime);
  const statementLabel = isIntl ? t('projects.tieOut.incomeStatement') : t('projects.tieOut.b02');
  const drillPeriod = ledgerDrilldownPeriod(report.periodKind, report.period);
  const canLinkLedger = Boolean(slug);

  const renderBucketRow = (
    row: CostingProjectPnlBucketOut,
    opts?: { variant?: 'project' | 'other' | 'unassigned'; testId?: string },
  ) => {
    const variant = opts?.variant ?? 'project';
    const rowKey =
      variant === 'other'
        ? 'other-assigned'
        : variant === 'unassigned'
          ? 'unassigned'
          : `${row.costObjectKind ?? 'none'}:${row.costObjectCode}`;
    const kindText =
      variant === 'other'
        ? t('projects.kindNames.other_assigned')
        : variant === 'unassigned'
          ? t('projects.kindNames.unassigned')
          : row.costObjectKind
            ? t(`projects.kindNames.${row.costObjectKind}`)
            : t('projects.kindNames.unassigned');
    const canLinkProject =
      variant === 'project' &&
      Boolean(slug) &&
      report.projectsLookupAvailable &&
      row.costObjectKind === 'project' &&
      row.costObjectId !== null;

    return (
      <TableRow
        key={rowKey}
        className={cn(variant !== 'project' && 'bg-muted/40')}
        data-testid={opts?.testId ?? `costing-project-row-${row.costObjectCode}`}
      >
        <TableCell className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5 min-w-0">
            <Badge variant={variant === 'project' ? 'outline' : 'secondary'} className="accounting-status-badge">
              {kindText}
            </Badge>
            {/* The summary rows' codes are reserved words of the report (UNASSIGNED, OTHER_ASSIGNED), not tags (#13204). */}
            {variant === 'project' && (
              <span className="font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {row.costObjectCode}
              </span>
            )}
          </div>
          <div className="mt-0.5 min-w-0 font-medium text-foreground [overflow-wrap:anywhere]">
            {canLinkProject && slug && row.costObjectId ? (
              <Link
                to="/$slug/projects/$id"
                params={{ slug, id: row.costObjectId }}
                className="text-link hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
              >
                {row.label}
              </Link>
            ) : variant === 'project' ? (
              row.label
            ) : null}
          </div>
        </TableCell>
        <TableCell className="text-right">
          <MoneyText>{formatMoney(row.revenue, locale, effectiveCurrency)}</MoneyText>
        </TableCell>
        <TableCell className="text-right">
          <MoneyText>{formatMoney(row.directCost, locale, effectiveCurrency)}</MoneyText>
        </TableCell>
        <TableCell className="text-right">
          <MoneyText className={cn(row.grossProfit.startsWith('-') && 'text-destructive')}>
            {formatMoney(row.grossProfit, locale, effectiveCurrency)}
          </MoneyText>
        </TableCell>
        <TableCell className="text-right">
          <MoneyText>{formatMoney(row.opex, locale, effectiveCurrency)}</MoneyText>
        </TableCell>
        <TableCell className="text-right">
          <MoneyText className={cn(row.netProfit.startsWith('-') && 'text-destructive')}>
            {formatMoney(row.netProfit, locale, effectiveCurrency)}
          </MoneyText>
        </TableCell>
        <TableCell className="text-right font-mono tabular-nums">
          {row.netMarginPct !== null ? t('stats.marginPctValue', { pct: row.netMarginPct }) : '--'}
        </TableCell>
        <TableCell className="text-right font-mono text-xs tabular-nums text-muted-foreground">
          {String(row.entryCount)}
        </TableCell>
        <TableCell>
          <div className="flex flex-wrap items-center gap-2">
            <Badge
              variant={statusBadgeVariant(row.status)}
              className="accounting-status-badge"
              data-testid={`costing-project-badge-${row.costObjectCode}`}
            >
              {t(`status.${row.status}`)}
            </Badge>
            {canLinkLedger && slug && (
              <Link
                to="/$slug/ledger"
                params={{ slug }}
                search={{ period: drillPeriod, report: 'generalLedger' }}
                className="inline-flex min-h-11 items-center text-xs text-link hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring md:min-h-0 pointer-coarse:min-h-11"
                data-testid={`costing-project-ledger-link-${row.costObjectCode}`}
              >
                {t('projects.drillLedger')}
              </Link>
            )}
          </div>
        </TableCell>
      </TableRow>
    );
  };

  return (
    <div className="space-y-4">
      <Alert
        className={cn(
          'accounting-panel-reveal',
          report.tieOut.reconciled
            ? 'border-border bg-muted/30'
            : 'border-warning/50 bg-warning/10',
        )}
        data-testid="costing-projects-tie-out-banner"
        role="status"
      >
        <AlertTitle className="flex flex-wrap items-center gap-2">
          <span>{t('projects.tieOut.title', { statement: statementLabel })}</span>
          <Badge
            variant={report.tieOut.reconciled ? 'success' : 'warning'}
            className="accounting-status-badge"
            data-testid="costing-projects-tie-out-badge"
          >
            {report.tieOut.reconciled
              ? t('projects.tieOut.reconciled')
              : t('projects.tieOut.mismatch')}
          </Badge>
          <span className="font-mono text-xs font-normal text-muted-foreground">
            {t('projects.rangeText', { from: report.from, to: report.to })}
          </span>
        </AlertTitle>
        <AlertDescription className="mt-2 space-y-2">
          <div className="grid gap-2 text-xs sm:grid-cols-2 lg:grid-cols-4">
            <div className="min-w-0 rounded-md border border-border/60 bg-background/70 p-2">
              <p className="text-muted-foreground">{t('projects.tieOut.statementNetRevenue', { statement: statementLabel })}</p>
              <p className="mt-0.5 font-mono font-medium text-foreground tabular-nums [overflow-wrap:anywhere]">
                {formatMoney(report.tieOut.b02NetRevenue, locale, effectiveCurrency)}
              </p>
            </div>
            <div className="min-w-0 rounded-md border border-border/60 bg-background/70 p-2">
              <p className="text-muted-foreground">{t('projects.tieOut.statementCogs', { statement: statementLabel })}</p>
              <p className="mt-0.5 font-mono font-medium text-foreground tabular-nums [overflow-wrap:anywhere]">
                {formatMoney(report.tieOut.b02Cogs, locale, effectiveCurrency)}
              </p>
            </div>
            <div className="min-w-0 rounded-md border border-border/60 bg-background/70 p-2">
              <p className="text-muted-foreground">{t('projects.tieOut.statementOpex', { statement: statementLabel })}</p>
              <p className="mt-0.5 font-mono font-medium text-foreground tabular-nums [overflow-wrap:anywhere]">
                {formatMoney(report.tieOut.b02Opex, locale, effectiveCurrency)}
              </p>
            </div>
            <div className="min-w-0 rounded-md border border-border/60 bg-background/70 p-2">
              <p className="text-muted-foreground">{t('projects.tieOut.unassignedNetProfit')}</p>
              <p className="mt-0.5 font-mono font-medium text-foreground tabular-nums [overflow-wrap:anywhere]">
                {formatMoney(report.unassigned.netProfit, locale, effectiveCurrency)}
              </p>
            </div>
          </div>

          <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {t('projects.tieOut.wipNote', {
              wip: formatMoney(report.tieOut.wipMovement, locale, effectiveCurrency),
            })}
            {!report.tieOut.reconciled && (
              <>
                {' '}
                {t('projects.tieOut.diffSummary', {
                  revDiff: formatMoney(report.tieOut.revenueDiff, locale, effectiveCurrency),
                  costDiff: formatMoney(report.tieOut.directCostDiff, locale, effectiveCurrency),
                  opexDiff: formatMoney(report.tieOut.opexDiff, locale, effectiveCurrency),
                  netDiff: formatMoney(report.tieOut.netProfitDiff, locale, effectiveCurrency),
                })}
              </>
            )}
          </p>

          {report.truncated && report.otherAssigned && (
            <p className="text-xs text-muted-foreground" data-testid="costing-projects-truncated-notice">
              {hasKindFilter
                ? t('projects.tieOut.truncatedNoticeFiltered', {
                    shown: String(report.projects.length),
                  })
                : t('projects.tieOut.truncatedNotice', {
                    shown: String(report.projects.length),
                    total: String(report.totalAssignedCount),
                  })}
            </p>
          )}

          {canLinkLedger && slug && (
            <div className="space-y-1 pt-1">
              <div className="flex flex-wrap items-center gap-4">
                <Link
                  to="/$slug/ledger"
                  params={{ slug }}
                  search={{ period: drillPeriod, report: 'statements' }}
                  className="inline-flex min-h-11 items-center text-xs font-medium text-link hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring md:min-h-0 pointer-coarse:min-h-11"
                  data-testid="costing-projects-open-statements"
                >
                  {t('projects.tieOut.openStatementLink', { statement: statementLabel })}
                </Link>
                <Link
                  to="/$slug/ledger"
                  params={{ slug }}
                  search={{ period: drillPeriod, report: 'trialBalance' }}
                  className="inline-flex min-h-11 items-center text-xs font-medium text-link hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring md:min-h-0 pointer-coarse:min-h-11"
                  data-testid="costing-projects-open-trial-balance"
                >
                  {t('projects.tieOut.openTrialBalanceLink')}
                </Link>
              </div>
              {report.periodKind === 'ytd' && (
                <p className="text-xs text-muted-foreground" data-testid="costing-projects-ytd-ledger-note">
                  {t('projects.tieOut.ytdLedgerNote', { period: drillPeriod })}
                </p>
              )}
            </div>
          )}
        </AlertDescription>
      </Alert>

      {filteredRows.length === 0 && hasActiveFilters ? (
        <div className="accounting-panel-reveal">
          <Empty
            title={t('projects.emptyFilteredTitle')}
            hint={report.truncated ? t('projects.emptyFilteredTruncatedHint') : t('projects.emptyFilteredHint')}
            action={
              <Button
                type="button"
                variant="outline"
                className="min-h-11 pointer-coarse:min-h-11"
                onClick={onResetFilters}
              >
                {t('resetFilters')}
              </Button>
            }
          />
        </div>
      ) : (
        <div className="accounting-table-region">
          <Table
            container={{
              tabIndex: 0,
              role: 'region',
              'aria-label': t('tabs.projects'),
              className:
                'max-h-[520px] overflow-auto rounded-md border focus-visible:ring-2 focus-visible:ring-ring print:max-h-none print:overflow-visible',
            }}
            data-testid="costing-table-projects"
          >
            <TableHeader className="sticky top-0 z-10 bg-muted [&_th]:bg-muted">
              <TableRow>
                <TableHead scope="col">{t('projects.columns.object')}</TableHead>
                <TableHead scope="col" className="text-right">{t('columns.revenue')}</TableHead>
                <TableHead scope="col" className="text-right">{t('projects.columns.directCost')}</TableHead>
                <TableHead scope="col" className="text-right">{t('columns.grossProfit')}</TableHead>
                <TableHead scope="col" className="text-right">{t('projects.columns.opex')}</TableHead>
                <TableHead scope="col" className="text-right">{t('projects.columns.netProfit')}</TableHead>
                <TableHead scope="col" className="text-right">{t('projects.columns.netMarginPct')}</TableHead>
                <TableHead scope="col" className="text-right">{t('projects.columns.entryCount')}</TableHead>
                <TableHead scope="col">{t('columns.status')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filteredRows.map((row) => renderBucketRow(row))}
              {filteredRows.length === 0 && !hasActiveFilters && (
                <TableRow data-testid="costing-projects-no-tagged-row">
                  <TableCell colSpan={9} className="py-6 text-center text-sm text-muted-foreground">
                    {t('projects.emptyNoTaggedHint')}
                  </TableCell>
                </TableRow>
              )}
              {report.otherAssigned &&
                renderBucketRow(report.otherAssigned, {
                  variant: 'other',
                  testId: 'costing-project-row-OTHER_ASSIGNED',
                })}
              {renderBucketRow(report.unassigned, {
                variant: 'unassigned',
                testId: 'costing-project-row-UNASSIGNED',
              })}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}
