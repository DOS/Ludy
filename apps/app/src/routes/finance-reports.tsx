// SPDX-License-Identifier: AGPL-3.0-only
// Unified SME Accounting Reports Hub (/$slug/accounting/reports, Wave 69c, Refs #8104):
// Instant diacritic-insensitive Vietnamese search, category pills, org-scoped pinned favorites,
// live typed links to every finance report, and 1-click Excel export drawer.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  ACCOUNTING_STANDARD_META,
  isGlobalPack,
  isInternationalRegime,
  type ExportTemplateVoucherKind,
  type InternationalAccountingRegime,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { cn } from '@ludy/ui/lib/utils';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { ExportTemplateDrawer } from '../components/export-template-drawer.tsx';
import {
  InternationalStatementsPanel,
  type InternationalStatementLineClick,
} from '../components/finance/international-statements-panel.tsx';
import {
  StatementDrilldownSheet,
  type StatementDrilldownTarget,
} from '../components/finance/statement-drilldown-sheet.tsx';
import { ReportTargetLink } from '../components/frequent-reports-card.tsx';
import { CardSkeleton, Empty, ErrorText, LoadError, PageCanvas, PageHeader, TableSkeleton } from '../components/ui.tsx';
import { GlobalFinanceInfoNote } from '../components/vn-only-guard.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { apiFetch, errorMessage, getCurrentOrg, orpc } from '../lib/api.ts';
import { exportQuery } from '../lib/legal-entity-choice.ts';
import {
  FINANCE_REPORTS_CATALOG,
  FINANCE_REPORT_CATEGORIES,
  VN_ONLY_FINANCE_REPORT_IDS,
  filterFinanceReports,
  loadPinnedFinanceReports,
  resolveFinanceReportDisplay,
  togglePinnedFinanceReport,
  type FinanceReportCategory,
  type FinanceReportItem,
} from '../lib/finance-reports-catalog.ts';

function currentMonthPeriod(): string {
  return new Date().toISOString().slice(0, 7);
}

export function InternationalReportsHero({
  slug,
  regime,
  period,
  onExportExcel,
  isExportingExcel = false,
  exportExcelError = null,
}: {
  slug: string;
  regime: InternationalAccountingRegime;
  period?: string | undefined;
  onExportExcel?: (() => void) | undefined;
  isExportingExcel?: boolean | undefined;
  exportExcelError?: string | null | undefined;
}) {
  const t = useTranslations('financeReports');
  const meta = ACCOUNTING_STANDARD_META[regime];
  const statementsSearch = period ? { report: 'statements' as const, period } : { report: 'statements' as const };
  const trialBalanceSearch = period ? { report: 'trialBalance' as const, period } : { report: 'trialBalance' as const };
  return (
    <section
      aria-labelledby="finance-reports-intl-heading"
      className="mb-6"
      data-testid="finance-reports-intl-hero"
    >
      <Card className="accounting-panel-reveal p-4 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="secondary" className="accounting-status-badge" data-testid="finance-reports-intl-standard-badge">
                {meta.displayLabel}
              </Badge>
              <span className="font-mono text-xs text-muted-foreground">
                1000/1010 · 1100 · 2000 · 4000 · 5000
              </span>
            </div>
            <h2 id="finance-reports-intl-heading" className="text-base font-semibold text-foreground">
              {t('intl.heroTitle')}
            </h2>
            <p className="text-xs text-muted-foreground">
              {t('intl.heroSubtitle', { standard: meta.displayLabel })}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Link
              to="/$slug/ledger"
              params={{ slug }}
              search={statementsSearch}
              className={cn(buttonVariants({ variant: 'default', size: 'sm' }), 'min-h-11')}
              data-testid="finance-reports-intl-open-statements"
            >
              {t('intl.openStatementsPdfAction')}
            </Link>
            {onExportExcel && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11"
                disabled={isExportingExcel}
                onClick={onExportExcel}
                data-testid="finance-reports-intl-export-xlsx"
              >
                {t('intl.exportExcelAction')}
              </Button>
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
          <Link
            to="/$slug/ledger"
            params={{ slug }}
            search={statementsSearch}
            className="accounting-card-hover flex min-h-11 flex-col justify-between gap-1 rounded-lg border border-border bg-background p-3 transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="finance-reports-intl-card-bs"
          >
            <span className="text-xs font-medium text-foreground">{meta.statementTitles.balanceSheet}</span>
            <span className="font-mono text-xs text-muted-foreground">1000-3999</span>
          </Link>
          <Link
            to="/$slug/ledger"
            params={{ slug }}
            search={statementsSearch}
            className="accounting-card-hover flex min-h-11 flex-col justify-between gap-1 rounded-lg border border-border bg-background p-3 transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="finance-reports-intl-card-is"
          >
            <span className="text-xs font-medium text-foreground">{meta.statementTitles.incomeStatement}</span>
            <span className="font-mono text-xs text-muted-foreground">4000-8999</span>
          </Link>
          <Link
            to="/$slug/ledger"
            params={{ slug }}
            search={statementsSearch}
            className="accounting-card-hover flex min-h-11 flex-col justify-between gap-1 rounded-lg border border-border bg-background p-3 transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="finance-reports-intl-card-cf"
          >
            <span className="text-xs font-medium text-foreground">{meta.statementTitles.cashFlow}</span>
            <span className="font-mono text-xs text-muted-foreground">1000/1010</span>
          </Link>
          <Link
            to="/$slug/ledger"
            params={{ slug }}
            search={trialBalanceSearch}
            className="accounting-card-hover flex min-h-11 flex-col justify-between gap-1 rounded-lg border border-border bg-background p-3 transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="finance-reports-intl-card-tb"
          >
            <span className="text-xs font-medium text-foreground">{meta.statementTitles.trialBalance}</span>
            <span className="font-mono text-xs text-muted-foreground">1000-8999</span>
          </Link>
        </div>

        {exportExcelError && <ErrorText>{exportExcelError}</ErrorText>}
      </Card>
    </section>
  );
}

function ReportCard({
  report,
  slug,
  pinned,
  isInternational,
  hideVnTemplateExport,
  onTogglePin,
  onExport,
}: {
  report: FinanceReportItem;
  slug: string;
  pinned: boolean;
  isInternational: boolean;
  hideVnTemplateExport: boolean;
  onTogglePin: (reportId: string) => void;
  onExport: (voucherKind: ExportTemplateVoucherKind) => void;
}) {
  const t = useTranslations('financeReports');
  const locale = useLocale();
  const { code, title, description } = resolveFinanceReportDisplay(report, locale, isInternational);

  return (
    <Card className="accounting-card-hover flex h-full flex-col justify-between gap-3 p-4" data-testid={`finance-report-card-${report.id}`}>
      <div className="space-y-1.5">
        <div className="flex items-start justify-between gap-2">
          <h3 className="text-sm font-semibold text-foreground">{title}</h3>
          <Badge variant="secondary" className="accounting-status-badge shrink-0 font-mono text-xs">
            {code}
          </Badge>
        </div>
        <p className="line-clamp-2 text-xs text-muted-foreground">{description}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2 pt-1">
        <ReportTargetLink
          report={report}
          slug={slug}
          testId={`finance-report-open-${report.id}`}
          className={cn(buttonVariants({ variant: 'default', size: 'sm' }), 'min-h-11')}
        >
          {t('openReport')}
        </ReportTargetLink>
        {!hideVnTemplateExport && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11"
            onClick={() => onExport(report.exportVoucherKind)}
            data-testid={`finance-report-export-${report.id}`}
          >
            {t('exportExcelAction')}
          </Button>
        )}
        <Button
          type="button"
          variant={pinned ? 'secondary' : 'ghost'}
          size="sm"
          className="ml-auto min-h-11"
          aria-pressed={pinned}
          aria-label={pinned ? t('unpinAria', { name: title }) : t('pinAria', { name: title })}
          onClick={() => onTogglePin(report.id)}
          data-testid={`finance-report-pin-${report.id}`}
        >
          {pinned ? t('unpinAction') : t('pinAction')}
        </Button>
      </div>
    </Card>
  );
}

export function FinanceReportsPage() {
  const t = useTranslations('financeReports');
  const tg = useTranslations('globalBooks');
  const tl = useTranslations('ledger');
  const f = useFormat();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const entity = useChosenEntity();
  const org = useQuery(orpc.org.get.queryOptions());

  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<FinanceReportCategory | 'all'>('all');
  const [pinnedIds, setPinnedIds] = useState<string[]>(() => loadPinnedFinanceReports(slug));
  const [exportDrawerOpen, setExportDrawerOpen] = useState(false);
  const [exportVoucherKind, setExportVoucherKind] = useState<ExportTemplateVoucherKind>('purchase');
  const statementsPeriod = useMemo(() => currentMonthPeriod(), []);
  const drilldownSheetId = `finance-reports-intl-drilldown-${useId()}`;
  const drilldownTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [activeDrilldown, setActiveDrilldown] = useState<StatementDrilldownTarget | null>(null);

  useEffect(() => {
    setPinnedIds(loadPinnedFinanceReports(slug));
  }, [slug]);

  useEffect(() => {
    setActiveDrilldown(null);
    drilldownTriggerRef.current = null;
  }, [slug, entity.legalEntityId]);

  const pinnedSet = useMemo(() => new Set(pinnedIds), [pinnedIds]);
  const orgMatchesSlug = org.data?.slug === slug;
  const isGlobalOrg = orgMatchesSlug && isGlobalPack(org.data);
  const booksEffective = useQuery({
    ...orpc.booksRegime.effective.queryOptions({
      input: entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {},
    }),
    enabled: isGlobalOrg && entity.ready,
  });
  const activeIntlRegime: InternationalAccountingRegime | null =
    isGlobalOrg && booksEffective.data && isInternationalRegime(booksEffective.data.regime)
      ? booksEffective.data.regime
      : null;
  const hasIntlCoa = activeIntlRegime !== null;
  const intlStatementsQuery = useQuery({
    ...orpc.ledger.statements.queryOptions({
      input: { period: statementsPeriod, legalEntityId: entity.legalEntityId },
    }),
    enabled: activeIntlRegime !== null && entity.ready,
  });
  const exportIntlXlsx = useMutation({
    mutationFn: async () => {
      const response = await apiFetch(
        `/api/export/statements.xlsx?${exportQuery({ period: statementsPeriod }, entity.legalEntityId)}`,
      );
      const url = URL.createObjectURL(await response.blob());
      const a = document.createElement('a');
      a.href = url;
      a.download = tg('statements.exportFile', { period: statementsPeriod, org: getCurrentOrg() ?? 'org' });
      a.click();
      URL.revokeObjectURL(url);
    },
  });
  const chosenEntityName =
    entity.entities.find((e) => e.id === entity.legalEntityId)?.name ??
    entity.entities.find((e) => e.isDefault)?.name ??
    getCurrentOrg() ??
    undefined;
  const totalAvailableReports = useMemo(
    () =>
      isGlobalOrg
        ? FINANCE_REPORTS_CATALOG.filter((report) => !VN_ONLY_FINANCE_REPORT_IDS.has(report.id)).length
        : FINANCE_REPORTS_CATALOG.length,
    [isGlobalOrg],
  );

  const filtered = useMemo(
    () => filterFinanceReports(query, category, pinnedIds, { isGlobalPack: isGlobalOrg }),
    [query, category, pinnedIds, isGlobalOrg],
  );

  const pinnedReports = useMemo(
    () => filtered.filter((report) => pinnedSet.has(report.id)),
    [filtered, pinnedSet],
  );

  const groupedByCategory = useMemo(() => {
    const filteredIds = new Set(filtered.map((report) => report.id));
    const groups: Array<{ category: FinanceReportCategory; items: FinanceReportItem[] }> = [];
    for (const cat of FINANCE_REPORT_CATEGORIES) {
      const items = FINANCE_REPORTS_CATALOG.filter(
        (report) => report.category === cat && filteredIds.has(report.id),
      );
      if (items.length > 0) groups.push({ category: cat, items });
    }
    return groups;
  }, [filtered]);

  const handleTogglePin = (reportId: string) => {
    setPinnedIds(togglePinnedFinanceReport(slug, reportId));
  };

  const handleOpenExport = (voucherKind: ExportTemplateVoucherKind) => {
    setExportVoucherKind(voucherKind);
    setExportDrawerOpen(true);
  };

  const handleIntlLineClick = (line: InternationalStatementLineClick, trigger: HTMLButtonElement) => {
    const stmt = intlStatementsQuery.data;
    if (!orgMatchesSlug || !stmt?.international) return;
    drilldownTriggerRef.current = trigger;
    const intlStartOfYear = stmt.comparison.startOfYear;
    const intlLastYear = stmt.comparison.lastYear;
    const intlIsYear = stmt.period.kind === 'year';
    if (line.statement === 'b01') {
      setActiveDrilldown({
        statement: 'b01',
        lineCode: line.lineCode,
        lineLabel: line.lineLabel,
        fromDate: stmt.period.from,
        toDate: stmt.b01.asOf,
        regime: stmt.international.regime,
        currency: stmt.international.currency,
        ...(intlStartOfYear
          ? {
              compareToDate: intlStartOfYear.asOf,
              compareLabel: tl('columns.startOfYear', { date: f.date(intlStartOfYear.asOf) }),
            }
          : {}),
      });
    } else {
      setActiveDrilldown({
        statement: 'b02',
        lineCode: line.lineCode,
        lineLabel: line.lineLabel,
        fromDate: stmt.b02.from,
        toDate: stmt.b02.to,
        regime: stmt.international.regime,
        currency: stmt.international.currency,
        ...(intlLastYear?.from && intlLastYear.to
          ? {
              compareFromDate: intlLastYear.from,
              compareToDate: intlLastYear.to,
              compareLabel: tl(intlIsYear ? 'columns.lastYear' : 'columns.sameLastYear', {
                period: intlLastYear.period,
              }),
            }
          : {}),
      });
    }
  };

  const canManageTemplates = org.data?.role === 'owner' || org.data?.role === 'admin';

  return (
    <PageCanvas>
      <PageHeader
        title={t('title')}
        subtitle={isGlobalOrg ? t('subtitleIntl') : t('subtitle')}
        actions={
          isGlobalOrg ? (
            <Link
              to="/$slug/ledger"
              params={{ slug }}
              search={{ report: 'statements', period: statementsPeriod }}
              className={cn(buttonVariants({ variant: 'outline', size: 'lg' }), 'min-h-11')}
              data-testid="finance-reports-intl-header-statements"
            >
              {t('intl.openStatementsPdfAction')}
            </Link>
          ) : (
            <Button
              type="button"
              variant="outline"
              size="lg"
              className="min-h-11"
              onClick={() => handleOpenExport('purchase')}
              data-testid="finance-reports-export-trigger"
            >
              {t('exportExcelAction')}
            </Button>
          )
        }
      />

      {isGlobalOrg && booksEffective.isError && (
        <div className="mb-6" data-testid="finance-reports-regime-error">
          <LoadError
            error={booksEffective.error}
            refetch={() => void booksEffective.refetch()}
            isFetching={booksEffective.isFetching}
          />
        </div>
      )}

      {isGlobalOrg && (!entity.ready || booksEffective.isPending) && (
        <div className="mb-6" data-testid="finance-reports-regime-loading">
          <CardSkeleton className="min-h-[196px]" />
        </div>
      )}

      {activeIntlRegime && (
        <InternationalReportsHero
          slug={slug}
          regime={activeIntlRegime}
          period={statementsPeriod}
          onExportExcel={() => exportIntlXlsx.mutate()}
          isExportingExcel={exportIntlXlsx.isPending}
          exportExcelError={
            !intlStatementsQuery.data?.international && exportIntlXlsx.error ? errorMessage(exportIntlXlsx.error) : null
          }
        />
      )}

      {activeIntlRegime && intlStatementsQuery.isError && (
        <div className="mb-8" data-testid="finance-reports-intl-statements-error">
          <LoadError
            error={intlStatementsQuery.error}
            refetch={() => void intlStatementsQuery.refetch()}
            isFetching={intlStatementsQuery.isFetching}
          />
        </div>
      )}

      {activeIntlRegime && intlStatementsQuery.isPending && (
        <div className="mb-8" data-testid="finance-reports-intl-statements-loading">
          <TableSkeleton rows={8} columns={3} />
        </div>
      )}

      {activeIntlRegime && intlStatementsQuery.data?.international && (
        <section
          aria-labelledby="finance-reports-intl-live-heading"
          className="accounting-entry-reveal accounting-table-region mb-8 space-y-3"
          data-testid="finance-reports-intl-statements-panel"
        >
          <h2 id="finance-reports-intl-live-heading" className="text-sm font-semibold text-foreground">
            {t('intl.liveStatementsTitle', { period: statementsPeriod })}
          </h2>
          <InternationalStatementsPanel
            international={intlStatementsQuery.data.international}
            period={intlStatementsQuery.data.period}
            slug={slug}
            orgName={chosenEntityName}
            legalEntityId={entity.legalEntityId}
            orgMatchesSlug={orgMatchesSlug}
            mixedCharts={intlStatementsQuery.data.mixedCharts === true}
            comparison={intlStatementsQuery.data.comparison}
            cashFlowLastYear={intlStatementsQuery.data.b03?.lastYear ?? null}
            variance={intlStatementsQuery.data.variance}
            onExportExcel={() => exportIntlXlsx.mutate()}
            isExportingExcel={exportIntlXlsx.isPending}
            exportExcelError={exportIntlXlsx.error ? errorMessage(exportIntlXlsx.error) : null}
            activeDrilldown={
              activeDrilldown && (activeDrilldown.statement === 'b01' || activeDrilldown.statement === 'b02')
                ? { statement: activeDrilldown.statement, lineCode: activeDrilldown.lineCode }
                : null
            }
            drilldownSheetId={drilldownSheetId}
            onLineClick={orgMatchesSlug ? handleIntlLineClick : undefined}
          />
        </section>
      )}

      <div className="mb-6 space-y-3">
        {isGlobalOrg && !booksEffective.isPending && !booksEffective.isError && !activeIntlRegime && (
          <GlobalFinanceInfoNote />
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={isGlobalOrg ? t('searchPlaceholderIntl') : t('searchPlaceholder')}
            aria-label={t('searchLabel')}
            className="min-h-11 max-w-xl flex-1"
            data-testid="finance-reports-search"
          />
          {query.length > 0 && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-11"
              onClick={() => setQuery('')}
              data-testid="finance-reports-clear-search"
            >
              {t('clearSearch')}
            </Button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('title')}>
          <Button
            type="button"
            variant={category === 'all' ? 'default' : 'outline'}
            size="sm"
            className="min-h-11"
            aria-pressed={category === 'all'}
            onClick={() => setCategory('all')}
            data-testid="finance-reports-cat-all"
          >
            {t('allCategories')}
          </Button>
          {FINANCE_REPORT_CATEGORIES.map((cat) => (
            <Button
              key={cat}
              type="button"
              variant={category === cat ? 'default' : 'outline'}
              size="sm"
              className="min-h-11"
              aria-pressed={category === cat}
              onClick={() => setCategory(cat)}
              data-testid={`finance-reports-cat-${cat}`}
            >
              {t(`categories.${cat}`)}
            </Button>
          ))}
          <span role="status" aria-live="polite" className="ml-auto text-xs text-subtle-foreground tabular-nums" data-testid="finance-reports-count">
            {t('resultCount', { shown: String(filtered.length), total: String(totalAvailableReports) })}
          </span>
        </div>
      </div>

      {filtered.length === 0 ? (
        <Empty
          title={t('emptyTitle')}
          hint={t('emptyHint')}
          action={
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => {
                setQuery('');
                setCategory('all');
              }}
            >
              {t('resetFilters')}
            </Button>
          }
        />
      ) : (
        <div className="accounting-entry-reveal space-y-8">
          {pinnedReports.length > 0 && (
            <section aria-labelledby="finance-reports-pinned" className="accounting-panel-reveal" data-testid="finance-reports-pinned-section">
              <h2 id="finance-reports-pinned" className="text-sm font-semibold text-foreground">
                {t('pinnedTitle')}
              </h2>
              <p className="mt-1 text-xs text-subtle-foreground">{t('pinnedSubtitle')}</p>
              <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2">
                {pinnedReports.map((report) => (
                  <ReportCard
                    key={`pinned-${report.id}`}
                    report={report}
                    slug={slug}
                    pinned
                    isInternational={hasIntlCoa}
                    hideVnTemplateExport={isGlobalOrg}
                    onTogglePin={handleTogglePin}
                    onExport={handleOpenExport}
                  />
                ))}
              </div>
            </section>
          )}

          {groupedByCategory.map(({ category: cat, items }, groupIndex) => (
            <section
              key={cat}
              aria-labelledby={`finance-reports-group-${cat}`}
              className={groupIndex >= 2 ? 'accounting-below-fold -mx-1 px-1' : undefined}
              data-testid={`finance-reports-group-${cat}`}
            >
              <h2 id={`finance-reports-group-${cat}`} className="text-sm font-semibold text-foreground">
                {t(`categories.${cat}`)}
              </h2>
              <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2">
                {items.map((report) => (
                  <ReportCard
                    key={report.id}
                    report={report}
                    slug={slug}
                    pinned={pinnedSet.has(report.id)}
                    isInternational={hasIntlCoa}
                    hideVnTemplateExport={isGlobalOrg}
                    onTogglePin={handleTogglePin}
                    onExport={handleOpenExport}
                  />
                ))}
              </div>
            </section>
          ))}
        </div>
      )}

      <ExportTemplateDrawer
        open={exportDrawerOpen}
        onOpenChange={setExportDrawerOpen}
        voucherKind={exportVoucherKind}
        canManage={canManageTemplates}
        legalEntityId={entity.legalEntityId}
      />

      <StatementDrilldownSheet
        open={orgMatchesSlug && activeDrilldown !== null}
        orgMatchesSlug={orgMatchesSlug}
        onClose={() => setActiveDrilldown(null)}
        slug={slug}
        period={statementsPeriod}
        legalEntityId={entity.legalEntityId}
        target={orgMatchesSlug ? activeDrilldown : null}
        sheetId={drilldownSheetId}
        finalFocus={() => (drilldownTriggerRef.current?.isConnected ? drilldownTriggerRef.current : true)}
      />
    </PageCanvas>
  );
}
