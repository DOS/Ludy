// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Accounting UI/UX smoothness Wave 5 (#12302): Journal, VAT, FCT,
// Year Closing, Bank Account Rules, and Bank Party Rules. Pending-query loading skeletons
// are rendered directly; the rest checks all 6 route sources for safe offscreen table
// containment, reduced-motion-safe motion classes, polite live status regions,
// focus-visible rings, >= 44px mobile touch targets, and Vy-only / AGPL-neutral guardrails.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const routerState = vi.hoisted(() => ({ hash: '' }));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <a href="#" className={className}>
      {children}
    </a>
  ),
  useLocation: () => ({ hash: routerState.hash, pathname: '/acme/settings', searchStr: '' }),
  useNavigate: () => () => Promise.resolve(),
  useParams: () => ({ slug: 'acme' }),
  useSearch: () => ({}),
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({
    ready: true,
    legalEntityId: '0195a1b2-c3d4-7000-8000-000000000010',
    entities: [],
    chosen: null,
  }),
}));

vi.mock('../src/components/notes-panel.tsx', () => ({
  RecordNotesPanel: () => null,
  notesInstalled: () => false,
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
const { BankAccountRulesCard } = await import('../src/routes/bank-account-rules.tsx');
const { BankPartyRulesCard } = await import('../src/routes/bank-party-rules.tsx');
const { FctPage } = await import('../src/routes/fct.tsx');
const { JournalPage } = await import('../src/routes/journal.tsx');
const { VatPage } = await import('../src/routes/vat.tsx');
const { YearClosingFormCard } = await import('../src/routes/year-closing.tsx');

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

describe('Wave 5 loading layout (#12302)', () => {
  beforeEach(() => {
    routerState.hash = '';
  });

  it('holds 3 entry-shaped cards with 3-column line rows on Journal while pending', () => {
    const html = renderPending(<JournalPage />);
    expect(html).toContain('data-testid="journal-skeleton"');
    const tagStart = html.lastIndexOf('<div', html.indexOf('data-testid="journal-skeleton"'));
    const skeletonHtml = html.slice(tagStart);
    expect(skeletonHtml).toMatch(/^<div[^>]*aria-busy="true"[^>]*data-testid="journal-skeleton"[^>]*>/);
    expect(skeletonHtml.match(/min-h-\[152px\]/g)).toHaveLength(3);
  });

  it('holds the stepper, 4-KPI result strip, tabs, and 3-column indicators table on VAT while pending', () => {
    const html = renderPending(<VatPage />);
    expect(html).toContain('data-testid="vat-skeleton"');
    expect(html).toContain('data-testid="vat-strip-skeleton"');
    expect(html).toContain('data-testid="vat-table-skeleton"');
    expect(html).not.toContain('data-testid="vat-strip"');
    const skeletonHtml = html.slice(html.indexOf('data-testid="vat-skeleton"'));
    expect(skeletonHtml.match(/aria-busy="true"/g)).toHaveLength(5);
    expect(skeletonHtml).toContain('min-h-11');
  });

  it('holds the 4 KPI cards and 10-column assessments table on FCT while pending', () => {
    const html = renderPending(<FctPage />);
    expect(html).toContain('data-testid="fct-stat-strip-skeleton"');
    expect(html).toContain('data-testid="fct-table-skeleton"');
    expect(html).not.toContain('data-testid="fct-kpis"');
    const skeletonHtml = html.slice(html.indexOf('data-testid="fct-stat-strip-skeleton"'));
    expect(skeletonHtml.match(/aria-busy="true"/g)).toHaveLength(5);
    expect(skeletonHtml).toContain('min-h-11');
  });

  it('holds the year selector silhouette on Year Closing while tax profile loads', () => {
    const html = renderPending(<YearClosingFormCard slug="acme" onClose={() => undefined} />);
    expect(html).toContain('data-testid="year-closing-skeleton"');
    expect(html).toContain('data-testid="year-closing-live-status"');
    const tagStart = html.lastIndexOf('<div', html.indexOf('data-testid="year-closing-skeleton"'));
    const skeletonHtml = html.slice(tagStart);
    expect(skeletonHtml).toMatch(/^<div[^>]*aria-busy="true"[^>]*data-testid="year-closing-skeleton"[^>]*>/);
    expect(skeletonHtml).toContain('h-11');
  });

  it('holds divided rows on Bank Account Rules while open and pending', () => {
    routerState.hash = '#bank-account-rules';
    const html = renderPending(<BankAccountRulesCard canManage />);
    expect(html).toContain('data-testid="bank-account-rules-skeleton"');
    expect(html).not.toContain('data-testid="bank-account-rules-live-status"');
    const skeletonHtml = html.slice(html.indexOf('data-testid="bank-account-rules-skeleton"'));
    expect(skeletonHtml.match(/aria-busy="true"/g)).toHaveLength(1);
    expect(skeletonHtml).toContain('min-h-11');
  });

  it('holds divided rows on Bank Party Rules while open and pending', () => {
    routerState.hash = '#bank-party-rules';
    const html = renderPending(<BankPartyRulesCard canManage />);
    expect(html).toContain('data-testid="bank-party-rules-skeleton"');
    expect(html).not.toContain('data-testid="bank-party-rules-live-status"');
    const skeletonHtml = html.slice(html.indexOf('data-testid="bank-party-rules-skeleton"'));
    expect(skeletonHtml.match(/aria-busy="true"/g)).toHaveLength(1);
    expect(skeletonHtml).toContain('min-h-11');
  });
});

describe('Wave 5 routes: containment, motion, live regions, focus, and 44px mobile targets (#12302)', () => {
  const routes = [
    {
      file: 'journal.tsx',
      tableContainers: 1,
      contain: [
        'accounting-entry-reveal',
        'accounting-panel-reveal',
        'accounting-status-badge',
        'accounting-table-region',
        'data-testid="journal-skeleton"',
        'data-testid="journal-shown"',
        'focus-visible:ring-2',
      ],
    },
    {
      file: 'vat.tsx',
      tableContainers: 6,
      contain: [
        'accounting-entry-reveal',
        'accounting-panel-reveal',
        'accounting-status-badge',
        'accounting-table-region',
        'accounting-stacked-cv',
        'accounting-below-fold',
        'data-testid="vat-skeleton"',
        'data-testid="vat-strip-skeleton"',
        'data-testid="vat-table-skeleton"',
        'data-testid="vat-live-status"',
        '<TableSkeleton columns={3} rows={8} rowClassName="min-h-11 py-2" />',
        'focus-visible:ring-2',
      ],
    },
    {
      file: 'fct.tsx',
      tableContainers: 2,
      contain: [
        'accounting-entry-reveal',
        'accounting-panel-reveal',
        'accounting-status-badge',
        'accounting-table-region',
        'accounting-stacked-cv',
        'accounting-below-fold',
        'data-testid="fct-stat-strip-skeleton"',
        'data-testid="fct-table-skeleton"',
        'data-testid="fct-live-status"',
        '<TableSkeleton rows={5} columns={10} rowClassName="min-h-11 py-2" />',
        'focus-visible:ring-2',
      ],
    },
    {
      file: 'year-closing.tsx',
      tableContainers: 0,
      contain: [
        'accounting-entry-reveal',
        'accounting-panel-reveal',
        'data-testid="year-closing-skeleton"',
        'data-testid="year-closing-live-status"',
        'focus-visible:ring-2',
      ],
    },
    {
      file: 'bank-account-rules.tsx',
      tableContainers: 1,
      contain: [
        'accounting-entry-reveal',
        'accounting-panel-reveal',
        'accounting-status-badge',
        'accounting-table-region',
        'data-testid="bank-account-rules-skeleton"',
        'data-testid="bank-account-rules-live-status"',
        '<RowsSkeleton rows={4} className="mt-0 accounting-shimmer" />',
        'focus-visible:ring-2',
      ],
    },
    {
      file: 'bank-party-rules.tsx',
      tableContainers: 1,
      contain: [
        'accounting-entry-reveal',
        'accounting-panel-reveal',
        'accounting-status-badge',
        'accounting-table-region',
        'data-testid="bank-party-rules-skeleton"',
        'data-testid="bank-party-rules-live-status"',
        '<RowsSkeleton rows={4} className="mt-0 accounting-shimmer" />',
        'focus-visible:ring-2',
      ],
    },
  ] as const;

  for (const route of routes) {
    it(`${route.file} uses the shared smoothness classes and safe containment`, () => {
      const src = read(route.file);
      for (const token of route.contain) expect(src, `${route.file} should contain ${token}`).toContain(token);
      // Containment sits outside the table/list's own scroll box so sticky headers keep working.
      const containerMatches = src.match(/<div className="accounting-table-region[^"]*">\s*<(?:DataTable|Table|ul)\b/g) ?? [];
      expect(containerMatches).toHaveLength(route.tableContainers);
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
      for (const control of ['NativeSelect', 'Input', 'DateInput', 'AmountInput']) {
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
