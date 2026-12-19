// SPDX-License-Identifier: AGPL-3.0-only
// BooksHealthCard unit tests (#9672): verify WCAG 2.2 AA dark/light pill classes and
// period/month drill-down search params on alert links.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FinanceBooksHealthResult } from '@ludy/kernel-contract';

const cache = vi.hoisted(() => ({ current: null as unknown as QueryClient }));
const capturedLinks = vi.hoisted(
  () => [] as Array<{ to: string; params?: Record<string, unknown> | undefined; search?: Record<string, unknown> | undefined; className?: string | undefined }>,
);

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    search,
    className,
    children,
  }: {
    to: string;
    params?: Record<string, unknown>;
    search?: Record<string, unknown>;
    className?: string;
    children: ReactNode;
  }) => {
    capturedLinks.push({ to, params, search, className });
    return (
      <a href={to} className={className}>
        {children}
      </a>
    );
  },
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ ready: true, legalEntityId: '00000000-0000-4000-8000-0000000000e1' }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return () => ({
            queryKey: path,
            queryFn: () => Promise.reject(new Error('not fetched')),
            retryOnMount: false,
          });
        }
        return node([...path, prop]);
      },
    });
  return { orpc: node([]) };
});

const { BooksHealthCard } = await import('../src/components/books-health-card.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

function renderCard(data: FinanceBooksHealthResult): string {
  capturedLinks.length = 0;
  cache.current.clear();
  cache.current.setQueryData(['financeBooksHealth', 'summary'], data);
  setActiveLocale('vi');
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>
        <BooksHealthCard slug="demo" />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

describe('BooksHealthCard (#9672)', () => {
  beforeEach(() => {
    capturedLinks.length = 0;
  });

  it('forwards period and month drill-down params and uses WCAG AA dark/light pill classes', () => {
    renderCard({
      month: '2026-12',
      legalEntityId: '00000000-0000-4000-8000-0000000000e1',
      purchasePeriod: '2026-Q4',
      score: 30,
      band: 'critical',
      items: [
        { key: 'missing_purchase_invoices', count: 7, amountVnd: null, severity: 'critical', weightDeducted: 30 },
        { key: 'unmatched_bank_lines', count: 2, amountVnd: null, severity: 'warning', weightDeducted: 20 },
        { key: 'tax_risk_blockers', count: 1, amountVnd: null, severity: 'warning', weightDeducted: 20 },
        { key: 'month_close_readiness', count: 0, amountVnd: null, severity: 'ok', weightDeducted: 0 },
        { key: 'pending_proposals', count: 0, amountVnd: null, severity: 'ok', weightDeducted: 0 },
      ],
      priorityHint: { kind: 'deterministic', text: '', topKey: 'missing_purchase_invoices' },
      receivedPendingReview: 0,
      overdueCount: 0,
    });

    const portalLink = capturedLinks.find((l) => l.to === '/$slug/portal-invoices');
    expect(portalLink?.search).toEqual({ period: '2026-Q4' });
    expect(portalLink?.className).toContain('hover:bg-destructive/15');
    expect(portalLink?.className).toContain('dark:text-foreground');

    const bankLink = capturedLinks.find((l) => l.to === '/$slug/bank');
    expect(bankLink?.search).toEqual({ month: '2026-12' });
    expect(bankLink?.className).toContain('hover:bg-warning/15');
    expect(bankLink?.className).toContain('dark:text-foreground');

    const crossAuditLink = capturedLinks.find((l) => l.to === '/$slug/accounting/month-end' && l.search?.tab === 'cross_audit');
    expect(crossAuditLink?.search).toEqual({ tab: 'cross_audit', month: '2026-12' });

    const checklistLink = capturedLinks.find((l) => l.to === '/$slug/accounting/month-end' && l.search?.tab === 'checklist');
    expect(checklistLink?.search).toEqual({ tab: 'checklist', month: '2026-12' });
  });

  it('falls back to scored month on portal-invoices link when purchasePeriod is null', () => {
    renderCard({
      month: '2026-11',
      legalEntityId: '00000000-0000-4000-8000-0000000000e1',
      purchasePeriod: null,
      score: 100,
      band: 'healthy',
      items: [
        { key: 'missing_purchase_invoices', count: 0, amountVnd: null, severity: 'ok', weightDeducted: 0 },
      ],
      priorityHint: { kind: 'deterministic', text: '', topKey: null },
      receivedPendingReview: 0,
      overdueCount: 0,
    });

    const portalLink = capturedLinks.find((l) => l.to === '/$slug/portal-invoices');
    expect(portalLink?.search).toEqual({ period: '2026-11' });
  });

  it('renders document-request received and overdue badges with deep-link search param when counts are positive', () => {
    const html = renderCard({
      month: '2026-12',
      legalEntityId: '00000000-0000-4000-8000-0000000000e1',
      purchasePeriod: '2026-12',
      score: 70,
      band: 'attention',
      items: [
        { key: 'unmatched_bank_lines', count: 1, amountVnd: null, severity: 'warning', weightDeducted: 20 },
      ],
      priorityHint: { kind: 'deterministic', text: '', topKey: 'unmatched_bank_lines' },
      receivedPendingReview: 3,
      overdueCount: 2,
    });

    expect(html).toContain('Đã nhận chứng từ chờ duyệt');
    expect(html).toContain('Quá hạn bổ sung');
    const docReqLinks = capturedLinks.filter((l) => l.to === '/$slug/bank' && l.search?.docRequests === 'open');
    expect(docReqLinks).toHaveLength(2);
    expect(docReqLinks[0]?.search).toEqual({ month: '2026-12', docRequests: 'open' });
  });
});
