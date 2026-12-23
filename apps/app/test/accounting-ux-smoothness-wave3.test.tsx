// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Accounting UI/UX smoothness Wave 3 (#12109): Recurring Sales Invoices, Risk Control,
// Tax Calendar, Payment Reminders, and Chart of Accounts. Pending-query loading skeletons are rendered directly;
// the rest checks all 5 route sources for the shared containment, motion, live-region, and 44px touch-target classes.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <a href="#" className={className}>
      {children}
    </a>
  ),
  useParams: () => ({ slug: 'acme' }),
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({
    ready: true,
    legalEntityId: '0195a1b2-c3d4-7000-8000-000000000010',
    entities: [],
    chosen: null,
  }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input === undefined ? path : [...path, opts.input],
            queryFn: () => new Promise(() => undefined),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    client: node([]),
    orpc: node([]),
    queryClient: new QC(),
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { ChartOfAccountsCard } = await import('../src/routes/accounts.tsx');
const { PaymentRemindersPage } = await import('../src/routes/payment-reminders.tsx');
const { RecurringSalesInvoicesPage } = await import('../src/routes/recurring-sales-invoices.tsx');

const ROUTES = join(fileURLToPath(new URL('../src/', import.meta.url)), 'routes');
const read = (file: string): string => readFileSync(join(ROUTES, file), 'utf8');

describe('Wave 3 loading layout (#12109)', () => {
  it('holds the KPI strip, the filter card and the table of Recurring Sales Invoices while they load', () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <I18nProvider>
          <RecurringSalesInvoicesPage />
        </I18nProvider>
      </QueryClientProvider>,
    );
    const skeleton = html.slice(html.indexOf('data-testid="recurring-sales-skeleton"'));
    expect(html).toContain('data-testid="recurring-sales-skeleton"');
    expect(skeleton).toContain('data-slot="stat-strip"');
    // Four KPI cards and the table say they are loading.
    expect(skeleton.match(/aria-busy="true"/g)).toHaveLength(5);
    expect(skeleton).toContain('min-h-15');
    expect(html).not.toContain('data-testid="recurring-sales-kpis"');
  });

  it('holds the KPI strip, aging buckets, filter bar and 8-column table of Payment Reminders while they load', () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <I18nProvider>
          <PaymentRemindersPage />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('data-testid="reminder-stat-strip-skeleton"');
    expect(html).toContain('data-testid="payment-reminders-skeleton"');
    expect(html).not.toContain('data-testid="reminder-stat-strip"');
    const stripAndBody = html.slice(html.indexOf('data-testid="reminder-stat-strip-skeleton"'));
    // Four KPI cards, five aging bucket cards, and the 8-column table skeleton all report aria-busy.
    expect(stripAndBody.match(/aria-busy="true"/g)).toHaveLength(10);
    expect(stripAndBody).toContain('min-h-15');
  });

  it('holds the search bar, filter pills and 6-column COA table skeleton while the Chart of Accounts browser loads', () => {
    const qc = new QueryClient();
    qc.setQueryData(['accounts', 'list'], []);
    const html = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <I18nProvider>
          <ChartOfAccountsCard canManage defaultBrowserOpen />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('data-testid="coa-browser-panel"');
    expect(html).toContain('data-testid="coa-browser-skeleton"');
    expect(html).not.toContain('data-testid="coa-browser-table"');
    const skeleton = html.slice(html.indexOf('data-testid="coa-browser-skeleton"'));
    expect(skeleton.match(/aria-busy="true"/g)).toHaveLength(1);
    expect(skeleton).toContain('min-h-11');
  });
});

describe('Wave 3 routes: containment, motion, live regions and focus (#12109)', () => {
  const routes = [
    {
      file: 'recurring-sales-invoices.tsx',
      tables: 1,
      contain: [
        'accounting-panel-reveal',
        'accounting-card-hover',
        'accounting-status-badge',
        'accounting-stacked-cv',
        '<RowsSkeleton rows={3} className="mt-0" />',
        'data-testid="recurring-sales-live-status"',
        'focus-visible:ring-2',
      ],
    },
    {
      file: 'risk-control.tsx',
      tables: 3,
      contain: [
        'accounting-panel-reveal',
        'accounting-below-fold',
        'accounting-status-badge',
        '<TableSkeleton columns={6} rows={2} />',
        '<TableSkeleton columns={5} rows={2} />',
        '<TableSkeleton columns={4} rows={2} />',
        'TAX_RISK_PAIR_KEY_VALUES.map((key) => (',
        'focus-visible:ring-2',
      ],
    },
    {
      file: 'tax-calendar.tsx',
      tables: 1,
      contain: [
        'accounting-panel-reveal',
        'accounting-card-hover',
        'accounting-status-badge',
        'accounting-stacked-cv',
        'data-testid="tax-calendar-skeleton"',
        '<TableSkeleton columns={6} rows={6} rowClassName="min-h-15 py-2" />',
      ],
    },
    {
      file: 'payment-reminders.tsx',
      tables: 2,
      contain: [
        'accounting-entry-reveal',
        'accounting-panel-reveal',
        'accounting-card-hover',
        'accounting-status-badge',
        'accounting-below-fold',
        'accounting-stacked-cv',
        'data-testid="reminder-stat-strip-skeleton"',
        'data-testid="payment-reminders-skeleton"',
        'data-testid="payment-reminders-live-status"',
        '<TableSkeleton columns={8} rows={5} rowClassName="min-h-15 py-2" />',
        'focus-visible:ring-2',
      ],
    },
    {
      file: 'accounts.tsx',
      tables: 1,
      contain: [
        'accounting-panel-reveal',
        'accounting-status-badge',
        'data-testid="coa-browser-skeleton"',
        '<TableSkeleton columns={6} rows={6} rowClassName="min-h-11 py-2" />',
        'role="status" aria-live="polite"',
        'focus-visible:ring-2',
      ],
    },
  ] as const;

  for (const route of routes) {
    it(`${route.file} uses the shared smoothness classes`, () => {
      const src = read(route.file);
      for (const token of route.contain) expect(src, `${route.file} should contain ${token}`).toContain(token);
      // The containment sits on a wrapper outside the table's own scroll box, so its sticky header keeps working.
      expect(src.match(/<div className="accounting-table-region[^"]*">\s*<(?:DataTable|Table)\b/g)).toHaveLength(route.tables);
      expect(src).toContain('aria-live="polite"');
      expect(src).not.toContain('transition-all');
    });

    it(`${route.file} keeps small buttons and button links at 44px`, () => {
      const src = read(route.file);
      for (const line of src.split('\n').filter((l) => l.includes('buttonVariants({'))) {
        expect(line).toContain('min-h-11');
      }
      for (const [tag] of src.matchAll(/<(?:NativeSelect|Input|DecimalInput)\n[\s\S]*?\n\s*\/?>\n/g)) {
        expect(tag).toContain('min-h-11');
      }
    });

    it(`${route.file} has no coworker chat control`, () => {
      // Comments may name the banned wording to forbid it; only the code counts.
      const src = read(route.file).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      expect(src).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)\b/i);
      expect(src).not.toMatch(/\bAsk\s+(Ly|Uy|Dy|My|Ty)\b/i);
      expect(src).not.toMatch(/\bAn\s+Nhân\b/i);
    });
  }
});
