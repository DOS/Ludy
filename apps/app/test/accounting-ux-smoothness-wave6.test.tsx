// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Accounting UI/UX smoothness Wave 6 (#12386): Marketplace Balance, Portal
// Invoices, E-invoice Connections, Books Regime, Receivable Review, Expense Variance, Quarter
// Summary, and Unusual Entries. Pending-query skeletons are rendered directly; the rest checks all
// 8 sources for safe containment, motion classes, live regions, focus rings and 44px targets.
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
  useLocation: () => ({ hash: '', pathname: '/acme/accounting', searchStr: '' }),
  useNavigate: () => () => Promise.resolve(),
  useParams: () => ({ slug: 'acme' }),
  useSearch: () => ({}),
}));

vi.mock('../src/components/marketplace-actions.tsx', () => ({ MarketplaceActions: () => null }));
vi.mock('../src/components/two-factor.tsx', () => ({ StepUpPrompt: () => null }));
vi.mock('../src/components/portal-sync.tsx', () => ({ PortalSyncPanel: () => null }));
vi.mock('../src/lib/auth.ts', () => ({ getConfig: () => ({ taxPortalSync: false }) }));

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
        if (prop === 'infiniteOptions') {
          return (opts?: { initialPageParam?: unknown; getNextPageParam?: unknown }) => ({
            queryKey: path,
            queryFn: () => new Promise(() => undefined),
            initialPageParam: opts?.initialPageParam,
            getNextPageParam: opts?.getNextPageParam ?? (() => undefined),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    apiFetch: () => new Promise(() => undefined),
    client: node([]),
    orpc: node([]),
    queryClient: new QC(),
    uploadFiles: () => Promise.resolve({ files: [] }),
    getCurrentOrg: () => 'acme',
    isStepUpRequired: () => false,
    takeOrgLeftNotice: () => null,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { BooksRegimeCard } = await import('../src/routes/books-regime.tsx');
const { EInvoiceConnectionsCard } = await import('../src/routes/einvoice-connections.tsx');
const { ExpenseVarianceCard } = await import('../src/routes/expense-variance-card.tsx');
const { MarketplaceBalancePage } = await import('../src/routes/marketplace-balance.tsx');
const { PortalListPage } = await import('../src/routes/portal-list.tsx');
const { QuarterSummaryCard } = await import('../src/routes/quarter-summary-card.tsx');
const { ReceivableReviewCard } = await import('../src/routes/receivable-review-card.tsx');
const { UnusualEntriesCard } = await import('../src/routes/unusual-entries-card.tsx');

const ROUTES = join(fileURLToPath(new URL('../src/', import.meta.url)), 'routes');
const read = (file: string): string => readFileSync(join(ROUTES, file), 'utf8');

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

function findJsxTags(src: string, tagName: string): string[] {
  const code = stripComments(src);
  const tags: string[] = [];
  const startRe = new RegExp(`<${tagName}(?=[\\s/>])`, 'g');
  for (const match of code.matchAll(startRe)) {
    const start = match.index;
    let i = start + match[0].length;
    let braceDepth = 0;
    let quote: '"' | "'" | null = null;
    while (i < code.length) {
      const ch = code[i];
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
        tags.push(code.slice(start, i + 1));
        break;
      }
      i += 1;
    }
  }
  return tags;
}

function renderPending(node: ReactNode): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>,
  );
}

// The opening tag that carries a test id.
function tagOf(html: string, testId: string): string {
  const at = html.indexOf(`data-testid="${testId}"`);
  expect(at, `${testId} should be rendered`).toBeGreaterThan(-1);
  return html.slice(html.lastIndexOf('<', at), html.indexOf('>', at) + 1);
}

describe('Wave 6 loading layout (#12386)', () => {
  const pending: ReadonlyArray<{ name: string; node: ReactNode; skeleton: string; live: string }> = [
    { name: 'Marketplace Balance', node: <MarketplaceBalancePage />, skeleton: 'marketplace-balance-skeleton', live: 'marketplace-balance-live-status' },
    { name: 'Portal Invoices', node: <PortalListPage />, skeleton: 'portal-list-skeleton', live: 'portal-live-status' },
    { name: 'Receivable Review', node: <ReceivableReviewCard ready />, skeleton: 'receivable-review-skeleton', live: 'receivable-review-live-status' },
    { name: 'Expense Variance', node: <ExpenseVarianceCard ready />, skeleton: 'expense-variance-skeleton', live: 'expense-variance-live-status' },
    { name: 'Quarter Summary', node: <QuarterSummaryCard ready />, skeleton: 'quarter-summary-skeleton', live: 'quarter-summary-live-status' },
    { name: 'Unusual Entries', node: <UnusualEntriesCard slug="acme" ready />, skeleton: 'unusual-entries-skeleton', live: 'unusual-entries-live-status' },
  ];

  for (const { name, node, skeleton, live } of pending) {
    it(`${name} holds a busy shimmer skeleton and keeps its live region mounted while pending`, () => {
      const html = renderPending(node);
      const tag = tagOf(html, skeleton);
      expect(tag).toContain('aria-busy="true"');
      expect(tag).toContain('accounting-shimmer');
      expect(html.slice(html.indexOf(`data-testid="${skeleton}"`))).toContain('data-slot="skeleton"');
      // Mounted before the data is, so the change of its text is announced.
      const status = tagOf(html, live);
      expect(status).toContain('role="status"');
      expect(status).toContain('aria-live="polite"');
    });
  }

  it('keeps the wording of the coworker line loading state for screen readers', () => {
    const html = renderPending(<MarketplaceBalancePage />);
    expect(tagOf(html, 'marketplace-line-loading')).toContain('aria-busy="true"');
    expect(html).toMatch(/data-testid="marketplace-line-loading"[^>]*><span class="sr-only">[^<]+<\/span>/);
  });

  it('holds divided rows on E-invoice Connections while pending', () => {
    const html = renderPending(<EInvoiceConnectionsCard role="owner" layout="inline" />);
    expect(tagOf(html, 'einvoice-connections-skeleton')).toContain('aria-busy="true"');
    expect(html).toContain('accounting-shimmer');
  });

  it('holds divided rows inside the closed Books Regime card while pending', () => {
    const html = renderPending(<BooksRegimeCard role="owner" />);
    expect(tagOf(html, 'books-regime-skeleton')).toContain('aria-busy="true"');
    expect(html).toContain('accounting-shimmer');
  });
});

describe('Wave 6 routes: containment, motion, live regions, focus, and 44px mobile targets (#12386)', () => {
  // The number of tables or lists wrapped. Books Regime has none: its card holds a few short lines, where a 480px placeholder would add a jump.
  const routes = [
    { file: 'marketplace-balance.tsx', containers: 1, stacked: 1 },
    { file: 'portal-list.tsx', containers: 2, stacked: 0 },
    { file: 'einvoice-connections.tsx', containers: 1, stacked: 0 },
    { file: 'books-regime.tsx', containers: 0, stacked: 0 },
    { file: 'receivable-review-card.tsx', containers: 3, stacked: 3 },
    { file: 'expense-variance-card.tsx', containers: 1, stacked: 0 },
    { file: 'quarter-summary-card.tsx', containers: 1, stacked: 0 },
    { file: 'unusual-entries-card.tsx', containers: 1, stacked: 0 },
  ] as const;

  for (const { file, containers, stacked } of routes) {
    it(`${file} uses the shared smoothness classes and safe containment`, () => {
      const src = read(file);
      expect(src).toContain('accounting-entry-reveal');
      expect(src).toContain('role="status"');
      expect(src).toContain('aria-live="polite"');
      expect(src).toContain('accounting-shimmer');
      expect(src).not.toContain('transition-all');
      // Containment sits outside the table or list's own scroll box so sticky headers keep working.
      const wrapped = src.match(/<div className="accounting-table-region[^"]*">\s*<(?:DataTable|Table|ul)\b/g) ?? [];
      expect(wrapped).toHaveLength(containers);
      expect(src.match(/accounting-table-region/g) ?? []).toHaveLength(containers);
      expect(src.match(/accounting-stacked-cv/g) ?? []).toHaveLength(stacked);
    });

    it(`${file} keeps buttons, tabs, inputs and selects at >= 44px on mobile, buttons with a focus ring`, () => {
      const src = read(file);
      for (const tag of findJsxTags(src, 'Button')) {
        expect(tag, `${file} Button target`).toContain('min-h-11');
        expect(tag, `${file} Button focus ring`).toContain('focus-visible:ring-2');
      }
      for (const control of ['TabsTrigger', 'NativeSelect', 'Input']) {
        for (const tag of findJsxTags(src, control)) expect(tag, `${file} ${control} target`).toContain('min-h-11');
      }
      for (const tag of findJsxTags(src, 'Link')) {
        expect(tag, `${file} Link target`).toContain('min-h-11');
        expect(tag, `${file} Link focus ring`).toContain('focus-visible:ring-2');
      }
    });

    it(`${file} has no coworker chat control`, () => {
      const src = stripComments(read(file));
      expect(src).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)\b/i);
      expect(src).not.toMatch(/\bAsk\s+(Ly|Uy|Dy|My|Ty)\b/i);
    });
  }
});
