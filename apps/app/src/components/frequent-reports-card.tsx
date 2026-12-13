// SPDX-License-Identifier: AGPL-3.0-only
// Compact "Báo cáo thường dùng" card (top 9 SME reports + link to the full Reports Hub)
// and typed TanStack Router Link helper for FinanceReportItem (Wave 69c, Refs #8104).
import type { ReactNode } from 'react';
import { Link } from '@tanstack/react-router';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { cn } from '@ludy/ui/lib/utils';
import { getFrequentFinanceReports, type FinanceReportItem } from '../lib/finance-reports-catalog.ts';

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
    case '/o/$slug/documents':
      return (
        <Link to="/o/$slug/documents" params={params} className={className} data-testid={testId}>
          {children}
        </Link>
      );
    case '/o/$slug/sales-invoices':
      return (
        <Link to="/o/$slug/sales-invoices" params={params} className={className} data-testid={testId}>
          {children}
        </Link>
      );
    case '/o/$slug/vat':
      return (
        <Link to="/o/$slug/vat" params={params} className={className} data-testid={testId}>
          {children}
        </Link>
      );
    case '/o/$slug/portal-invoices':
      return (
        <Link to="/o/$slug/portal-invoices" params={params} className={className} data-testid={testId}>
          {children}
        </Link>
      );
    case '/o/$slug/customers':
      return (
        <Link to="/o/$slug/customers" params={params} className={className} data-testid={testId}>
          {children}
        </Link>
      );
    case '/o/$slug/vendors':
      return (
        <Link to="/o/$slug/vendors" params={params} className={className} data-testid={testId}>
          {children}
        </Link>
      );
    case '/o/$slug/payment-reminders':
      return (
        <Link to="/o/$slug/payment-reminders" params={params} className={className} data-testid={testId}>
          {children}
        </Link>
      );
    case '/o/$slug/bank':
      return (
        <Link to="/o/$slug/bank" params={params} className={className} data-testid={testId}>
          {children}
        </Link>
      );
    case '/o/$slug/ledger':
      return (
        <Link
          to="/o/$slug/ledger"
          params={params}
          search={report.ledgerReport ? { report: report.ledgerReport } : {}}
          className={className}
          data-testid={testId}
        >
          {children}
        </Link>
      );
    case '/o/$slug/journal':
      return (
        <Link to="/o/$slug/journal" params={params} className={className} data-testid={testId}>
          {children}
        </Link>
      );
    case '/o/$slug/accounting/month-end':
      return (
        <Link to="/o/$slug/accounting/month-end" params={params} className={className} data-testid={testId}>
          {children}
        </Link>
      );
    case '/o/$slug/accounting/form-01-tndn':
      return (
        <Link to="/o/$slug/accounting/form-01-tndn" params={params} className={className} data-testid={testId}>
          {children}
        </Link>
      );
    case '/o/$slug/accounting/fct':
      return (
        <Link to="/o/$slug/accounting/fct" params={params} className={className} data-testid={testId}>
          {children}
        </Link>
      );
    case '/o/$slug/stock':
      return (
        <Link to="/o/$slug/stock" params={params} className={className} data-testid={testId}>
          {children}
        </Link>
      );
    case '/o/$slug/fixed-assets':
      return (
        <Link to="/o/$slug/fixed-assets" params={params} className={className} data-testid={testId}>
          {children}
        </Link>
      );
  }
}

export function FrequentReportsCard({ slug }: { slug: string }) {
  const t = useTranslations('financeReports');
  const locale = useLocale();
  const reports = getFrequentFinanceReports();

  return (
    <section aria-labelledby="frequent-reports-heading" className="mt-8" data-testid="frequent-reports-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 id="frequent-reports-heading" className="text-sm font-semibold text-foreground">
            {t('frequent.title')}
          </h2>
          <p className="mt-1 text-xs text-subtle-foreground">{t('frequent.subtitle')}</p>
        </div>
        <Link
          to="/o/$slug/accounting/reports"
          params={{ slug }}
          className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11')}
          data-testid="frequent-reports-view-all"
        >
          {t('frequent.viewAll')}
        </Link>
      </div>
      <Card className="mt-3 p-4">
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {reports.map((report) => {
            const title = locale === 'en' ? report.titleEn : report.titleVi;
            return (
              <ReportTargetLink
                key={report.id}
                report={report}
                slug={slug}
                testId={`frequent-report-${report.id}`}
                className="flex min-h-11 items-center justify-between gap-2 rounded-md border border-border px-3 py-2 text-sm text-foreground transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="truncate font-medium">{title}</span>
                <Badge variant="secondary" className="shrink-0 font-mono text-xs">
                  {report.code}
                </Badge>
              </ReportTargetLink>
            );
          })}
        </div>
      </Card>
    </section>
  );
}
