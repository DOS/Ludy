// SPDX-License-Identifier: AGPL-3.0-only
// Unified SME Accounting Reports Hub (/$slug/accounting/reports, Wave 69c, Refs #8104):
// Instant diacritic-insensitive Vietnamese search, category pills, org-scoped pinned favorites,
// live typed links to every finance report, and 1-click Excel export drawer.
import { useQuery } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';
import { useEffect, useMemo, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { isGlobalPack, type ExportTemplateVoucherKind } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { cn } from '@ludy/ui/lib/utils';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { ExportTemplateDrawer } from '../components/export-template-drawer.tsx';
import { ReportTargetLink } from '../components/frequent-reports-card.tsx';
import { Empty, PageCanvas, PageHeader } from '../components/ui.tsx';
import { GlobalFinanceInfoNote } from '../components/vn-only-guard.tsx';
import { orpc } from '../lib/api.ts';
import {
  FINANCE_REPORTS_CATALOG,
  FINANCE_REPORT_CATEGORIES,
  VN_ONLY_FINANCE_REPORT_IDS,
  filterFinanceReports,
  loadPinnedFinanceReports,
  togglePinnedFinanceReport,
  type FinanceReportCategory,
  type FinanceReportItem,
} from '../lib/finance-reports-catalog.ts';

function ReportCard({
  report,
  slug,
  pinned,
  onTogglePin,
  onExport,
}: {
  report: FinanceReportItem;
  slug: string;
  pinned: boolean;
  onTogglePin: (reportId: string) => void;
  onExport: (voucherKind: ExportTemplateVoucherKind) => void;
}) {
  const t = useTranslations('financeReports');
  const locale = useLocale();
  const title = locale === 'en' ? report.titleEn : report.titleVi;
  const description = locale === 'en' ? report.descriptionEn : report.descriptionVi;

  return (
    <Card className="flex h-full flex-col justify-between gap-3 p-4" data-testid={`finance-report-card-${report.id}`}>
      <div className="space-y-1.5">
        <div className="flex items-start justify-between gap-2">
          <h3 className="text-sm font-semibold text-foreground">{title}</h3>
          <Badge variant="secondary" className="shrink-0 font-mono text-xs">
            {report.code}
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
  const { slug } = useParams({ strict: false }) as { slug: string };
  const entity = useChosenEntity();
  const org = useQuery(orpc.org.get.queryOptions());

  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<FinanceReportCategory | 'all'>('all');
  const [pinnedIds, setPinnedIds] = useState<string[]>(() => loadPinnedFinanceReports(slug));
  const [exportDrawerOpen, setExportDrawerOpen] = useState(false);
  const [exportVoucherKind, setExportVoucherKind] = useState<ExportTemplateVoucherKind>('purchase');

  useEffect(() => {
    setPinnedIds(loadPinnedFinanceReports(slug));
  }, [slug]);

  const pinnedSet = useMemo(() => new Set(pinnedIds), [pinnedIds]);
  const isGlobalOrg = org.data?.slug === slug && isGlobalPack(org.data);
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

  const canManageTemplates = org.data?.role === 'owner' || org.data?.role === 'admin';

  return (
    <PageCanvas>
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        actions={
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
        }
      />

      <div className="mb-6 space-y-3">
        {isGlobalOrg && <GlobalFinanceInfoNote />}
        <div className="flex flex-wrap items-center gap-2">
          <Input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('searchPlaceholder')}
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
          <span className="ml-auto text-xs text-subtle-foreground" data-testid="finance-reports-count">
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
        <div className="space-y-8">
          {pinnedReports.length > 0 && (
            <section aria-labelledby="finance-reports-pinned" data-testid="finance-reports-pinned-section">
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
                    onTogglePin={handleTogglePin}
                    onExport={handleOpenExport}
                  />
                ))}
              </div>
            </section>
          )}

          {groupedByCategory.map(({ category: cat, items }) => (
            <section
              key={cat}
              aria-labelledby={`finance-reports-group-${cat}`}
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
    </PageCanvas>
  );
}
