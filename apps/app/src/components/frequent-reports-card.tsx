// SPDX-License-Identifier: AGPL-3.0-only
// Compact "Báo cáo thường dùng" card (top 9 SME reports + link to the full Reports Hub)
// and typed TanStack Router Link helper for FinanceReportItem (Wave 69c, Refs #8104).
import type { ReactNode } from 'react';
import { Link } from '@tanstack/react-router';
import { useLocale, useTranslations } from 'use-intl';
import { ACCOUNTING_STANDARD_META, type InternationalAccountingRegime } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { cn } from '@ludy/ui/lib/utils';
import {
  getFrequentFinanceReports,
  resolveFinanceReportDisplay,
  type FinanceReportItem,
} from '../lib/finance-reports-catalog.ts';

export interface ReportTargetLinkProps {
  report: FinanceReportItem;
  slug: string;
  className?: string | undefined;
  testId?: string | undefined;
  children: ReactNode;
}

// Exhaustive literal-route switcher so TanStack Router validates every <Link to="..."> strictly.
export function ReportTargetLink({ report, slug, className, testId, children }: ReportTargetLinkProps) {
  const params = { slug };
  switch (report.to) {
    case '/$slug/accounting':
      return (
        <Link
          to="/$slug/accounting"
          params={params}
          {...(report.accountingTab ? { hash: report.accountingTab } : {})}
          className={className}
          data-testid={testId}
        >
          {children}
        </Link>
      );
    case '/$slug/documents':
      return (
        <Link to="/$slug/documents" params={params} className={className} data-testid={testId}>
          {children}
        </Link>
      );
    case '/$slug/sales-invoices':
      return (
        <Link to="/$slug/sales-invoices" params={params} className={className} data-testid={testId}>
          {children}
        </Link>
      );
    case '/$slug/vat':
      return (
        <Link to="/$slug/vat" params={params} className={className} data-testid={testId}>
          {children}
        </Link>
      );
    case '/$slug/portal-invoices':
      return (
        <Link to="/$slug/portal-invoices" params={params} className={className} data-testid={testId}>
          {children}
        </Link>
      );
    case '/$slug/customers':
      return (
        <Link to="/$slug/customers" params={params} className={className} data-testid={testId}>
          {children}
        </Link>
      );
    case '/$slug/vendors':
      return (
        <Link to="/$slug/vendors" params={params} className={className} data-testid={testId}>
          {children}
        </Link>
      );
    case '/$slug/payment-reminders':
      return (
        <Link to="/$slug/payment-reminders" params={params} className={className} data-testid={testId}>
          {children}
        </Link>
      );
    case '/$slug/bank':
      return (
        <Link to="/$slug/bank" params={params} className={className} data-testid={testId}>
          {children}
        </Link>
      );
    case '/$slug/ledger':
      return (
        <Link
          to="/$slug/ledger"
          params={params}
          search={report.ledgerReport ? { report: report.ledgerReport } : {}}
          className={className}
          data-testid={testId}
        >
          {children}
        </Link>
      );
    case '/$slug/journal':
      return (
        <Link to="/$slug/journal" params={params} className={className} data-testid={testId}>
          {children}
        </Link>
      );
    case '/$slug/accounting/month-end':
      return (
        <Link to="/$slug/accounting/month-end" params={params} className={className} data-testid={testId}>
          {children}
        </Link>
      );
    case '/$slug/accounting/form-01-tndn':
      return (
        <Link to="/$slug/accounting/form-01-tndn" params={params} className={className} data-testid={testId}>
          {children}
        </Link>
      );
    case '/$slug/accounting/fct':
      return (
        <Link to="/$slug/accounting/fct" params={params} className={className} data-testid={testId}>
          {children}
        </Link>
      );
    case '/$slug/accounting/tax-calendar':
      return (
        <Link to="/$slug/accounting/tax-calendar" params={params} className={className} data-testid={testId}>
          {children}
        </Link>
      );
    case '/$slug/stock':
      return (
        <Link
          to="/$slug/stock"
          params={params}
          {...(report.stockTab ? { hash: report.stockTab } : {})}
          className={className}
          data-testid={testId}
        >
          {children}
        </Link>
      );
    case '/$slug/fixed-assets':
      return (
        <Link to="/$slug/fixed-assets" params={params} className={className} data-testid={testId}>
          {children}
        </Link>
      );
  }
}

export function FrequentReportsCard({
  slug,
  isGlobalPack = false,
  activeRegime = null,
}: {
  slug: string;
  isGlobalPack?: boolean | undefined;
  activeRegime?: InternationalAccountingRegime | null | undefined;
}) {
  const t = useTranslations('financeReports');
  const locale = useLocale();
  const isIntl = isGlobalPack || activeRegime !== null;
  const reports = getFrequentFinanceReports({ isGlobalPack: isIntl });

  return (
    <section aria-labelledby="frequent-reports-heading" className="mt-8" data-testid="frequent-reports-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 id="frequent-reports-heading" className="text-sm font-semibold text-foreground">
            {t('frequent.title')}
          </h2>
          <p className="mt-1 text-xs text-subtle-foreground">
            {isIntl ? t('frequent.subtitleIntl') : t('frequent.subtitle')}
          </p>
        </div>
        <Link
          to="/$slug/accounting/reports"
          params={{ slug }}
          className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11')}
          data-testid="frequent-reports-view-all"
        >
          {t('frequent.viewAll')}
        </Link>
      </div>
      <Card className="mt-3 p-4">
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {isIntl && (
            <Link
              to="/$slug/ledger"
              params={{ slug }}
              search={{ report: 'statements' }}
              data-testid="frequent-report-intl-statements"
              className="flex min-h-11 items-center justify-between gap-2 rounded-md border border-primary/30 bg-primary/5 px-3 py-2 text-sm text-foreground transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="truncate font-medium">{t('intl.statementsShortcutTitle')}</span>
              <Badge variant="secondary" className="shrink-0 font-mono text-xs">
                {activeRegime ? ACCOUNTING_STANDARD_META[activeRegime].shortLabel : t('intl.statementsBadgeFallback')}
              </Badge>
            </Link>
          )}
          {reports.map((report) => {
            const display = resolveFinanceReportDisplay(report, locale, isIntl);
            return (
              <ReportTargetLink
                key={report.id}
                report={report}
                slug={slug}
                testId={`frequent-report-${report.id}`}
                className="flex min-h-11 items-center justify-between gap-2 rounded-md border border-border px-3 py-2 text-sm text-foreground transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="truncate font-medium">{display.title}</span>
                <Badge variant="secondary" className="shrink-0 font-mono text-xs">
                  {display.code}
                </Badge>
              </ReportTargetLink>
            );
          })}
        </div>
      </Card>
    </section>
  );
}
