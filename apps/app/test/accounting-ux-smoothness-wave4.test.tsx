// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Accounting UI/UX smoothness Wave 4 (#12206): Approval Inbox,
// Inventory Costing, Bank Matched, Account Rules, and Opening Balance. Pending-query loading
// skeletons are rendered directly; the rest checks all 5 route sources for safe offscreen
// table containment, reduced-motion-safe motion classes, polite live status regions,
// focus-visible rings, >= 44px mobile touch targets, and Vy-only / AGPL-neutral guardrails.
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
    getCurrentOrg: () => 'acme',
    isStepUpRequired: () => false,
    takeOrgLeftNotice: () => null,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { TableSkeleton } = await import('../src/components/ui.tsx');
const { AccountRulesCard } = await import('../src/routes/account-rules.tsx');
const { FinanceCostingPage } = await import('../src/routes/finance-costing.tsx');
const { OpeningBalancePage } = await import('../src/routes/opening-balance.tsx');

const ROUTES = join(fileURLToPath(new URL('../src/', import.meta.url)), 'routes');
const read = (file: string): string => readFileSync(join(ROUTES, file), 'utf8');

function findJsxTags(src: string, tagName: string): string[] {
  const tags: string[] = [];
  const startRe = new RegExp(`<${tagName}(?=[\\s/>])`, 'g');
  for (const match of src.matchAll(startRe)) {
    const start = match.index;
    let i = start + match[0].length;
    let braceDepth = 0;
    let quote: '"' | "'" | null = null;
    while (i < src.length) {
      const ch = src[i];
      if (quote) {
        if (ch === '\\') i += 2;
        else {
          if (ch === quote) quote = null;
          i += 1;
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '{') {
        braceDepth += 1;
      } else if (ch === '}') {
        braceDepth = Math.max(0, braceDepth - 1);
      } else if (ch === '>' && braceDepth === 0) {
        tags.push(src.slice(start, i + 1));
        break;
      }
      i += 1;
    }
  }
  return tags;
}

describe('Wave 4 loading layout (#12206)', () => {
  it('holds the 4 KPI cards and 8-column SKU table of Inventory Costing while they load', () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <I18nProvider>
          <FinanceCostingPage />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('data-testid="costing-stat-strip-skeleton"');
    expect(html).toContain('data-testid="costing-table-skeleton"');
    expect(html).not.toContain('data-testid="costing-stat-strip"');
    const skeletonHtml = html.slice(html.indexOf('data-testid="costing-stat-strip-skeleton"'));
    // Four KPI card skeletons plus the 8-column table skeleton all report aria-busy.
    expect(skeletonHtml.match(/aria-busy="true"/g)).toHaveLength(5);
    expect(skeletonHtml).toContain('min-h-11');
  });

  it('holds the filter bar and divided rows of Account Rules while they load', () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <I18nProvider>
          <AccountRulesCard canManage />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('data-testid="account-rules-skeleton"');
    expect(html).not.toContain('data-testid="account-rules-live-status"');
    const skeleton = html.slice(html.indexOf('data-testid="account-rules-skeleton"'));
    expect(skeleton.match(/aria-busy="true"/g)).toHaveLength(1);
    expect(skeleton).toContain('min-h-11');
  });

  it('holds the 3 wizard cards of Opening Balance while org role loads', () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <I18nProvider>
          <OpeningBalancePage />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('data-testid="opening-balance-skeleton"');
    const skeleton = html.slice(html.indexOf('data-testid="opening-balance-skeleton"'));
    expect(skeleton.match(/aria-busy="true"/g)).toHaveLength(3);
    expect(skeleton).toContain('min-h-[124px]');
  });

  it('renders matched 8-column TableSkeleton with aria-busy for Bank Matched and Inbox rows', () => {
    const html = renderToStaticMarkup(
      <I18nProvider>
        <TableSkeleton columns={8} rows={6} rowClassName="min-h-15 py-2" />
      </I18nProvider>,
    );
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('min-h-15');
  });
});

describe('Wave 4 routes: containment, motion, live regions, focus, and 44px mobile targets (#12206)', () => {
  const routes = [
    {
      file: 'inbox.tsx',
      tableContainers: 2,
      contain: [
        'accounting-entry-reveal',
        'accounting-panel-reveal',
        'accounting-table-region',
        'data-testid="inbox-skeleton"',
        'data-testid="inbox-live-status"',
        'rowClassName="min-h-15 py-2"',
        'focus-visible:ring-2',
      ],
    },
    {
      file: 'finance-costing.tsx',
      tableContainers: 1,
      contain: [
        'accounting-entry-reveal',
        'accounting-panel-reveal',
        'accounting-status-badge',
        'accounting-table-region',
        'data-testid="costing-stat-strip-skeleton"',
        'data-testid="costing-table-skeleton"',
        'data-testid="costing-live-status"',
        '<TableSkeleton columns={activeTab === \'sku\' ? 8 : 7} rows={6} rowClassName="min-h-11 py-2" />',
        'focus-visible:ring-2',
      ],
    },
    {
      file: 'bank-matched.tsx',
      tableContainers: 1,
      contain: [
        'accounting-entry-reveal',
        'accounting-panel-reveal',
        'accounting-status-badge',
        'accounting-table-region',
        'accounting-stacked-cv',
        'data-testid="bank-matched-skeleton"',
        'data-testid="bank-matched-live-status"',
        '<TableSkeleton columns={8} rows={6} rowClassName="min-h-15 py-2" />',
        'focus-visible:ring-2',
      ],
    },
    {
      file: 'account-rules.tsx',
      tableContainers: 1,
      contain: [
        'accounting-entry-reveal',
        'accounting-panel-reveal',
        'accounting-status-badge',
        'accounting-table-region',
        'data-testid="account-rules-skeleton"',
        'data-testid="account-rules-live-status"',
        '<RowsSkeleton rows={5} className="mt-0" />',
        'focus-visible:ring-2',
      ],
    },
    {
      file: 'opening-balance.tsx',
      tableContainers: 1,
      contain: [
        'accounting-entry-reveal',
        'accounting-panel-reveal',
        'accounting-status-badge',
        'accounting-table-region',
        'accounting-below-fold',
        'data-testid="opening-balance-skeleton"',
        'data-testid="opening-balance-preview-skeleton"',
        'data-testid="opening-balance-live-status"',
        '<TableSkeleton columns={5} rows={5} rowClassName="min-h-11 py-2" />',
        'focus-visible:ring-2',
      ],
    },
  ] as const;

  for (const route of routes) {
    it(`${route.file} uses the shared smoothness classes and safe containment`, () => {
      const src = read(route.file);
      for (const token of route.contain) expect(src, `${route.file} should contain ${token}`).toContain(token);
      // Containment sits outside the table/list's own scroll box so sticky headers keep working.
      expect(
        src.match(/<div className="accounting-table-region[^"]*">\s*<(?:DataTable|Table|ul)\b/g),
      ).toHaveLength(route.tableContainers);
      expect(src).toContain('role="status"');
      expect(src).toContain('aria-live="polite"');
      expect(src).not.toContain('transition-all');
    });

    it(`${route.file} keeps small buttons, tabs, inputs, and selects at >= 44px on mobile`, () => {
      const src = read(route.file);
      for (const tag of findJsxTags(src, 'Button')) {
        if (/\bsize="(?:sm|xs)"/.test(tag)) {
          expect(tag, `${route.file} small Button must keep >= 44px mobile touch target`).toContain('min-h-11');
        }
      }
      for (const tag of findJsxTags(src, 'TabsTrigger')) {
        expect(tag, `${route.file} TabsTrigger must keep >= 44px mobile touch target`).toContain('min-h-11');
      }
      for (const control of ['NativeSelect', 'Input', 'DateInput']) {
        for (const tag of findJsxTags(src, control)) {
          expect(tag, `${route.file} ${control} must keep >= 44px mobile touch target`).toContain('min-h-11');
        }
      }
    });

    it(`${route.file} has no coworker chat control or vendor-specific branding`, () => {
      const src = read(route.file).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      expect(src).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)\b/i);
      expect(src).not.toMatch(/\bAsk\s+(Ly|Uy|Dy|My|Ty)\b/i);
      expect(src).not.toMatch(/\bAn\s+Nh[àâ]n\b/i);
    });
  }
});
