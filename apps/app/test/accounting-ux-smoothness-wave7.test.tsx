// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Accounting UI/UX smoothness Wave 7 (#12441): Accounting Overview,
// Staff Advances, CIT Estimate, Journal Voucher, Bank Feeds, Opening Balance, Voucher Print,
// and Unusual Entries, plus WCAG 2.5.3 Label in Name verification in EN and VI.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { FinanceUnusualEntries, StaffAdvances } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    className,
    'aria-label': ariaLabel,
  }: {
    children?: ReactNode;
    className?: string;
    'aria-label'?: string;
  }) => (
    <a href="#" className={className} aria-label={ariaLabel}>
      {children}
    </a>
  ),
  useLocation: () => ({ hash: '', pathname: '/acme/accounting', searchStr: '' }),
  useNavigate: () => () => Promise.resolve(),
  useParams: () => ({ slug: 'acme', id: '00000000-0000-4000-8000-0000000000a1' }),
  useSearch: () => ({}),
}));

vi.mock('../src/components/books-health-card.tsx', () => ({ BooksHealthCard: () => null }));
vi.mock('../src/components/accounting-workbench.tsx', () => ({ AccountingWorkbench: () => null }));
vi.mock('../src/components/finance/partner-requests-panel.tsx', () => ({ PartnerRequestsPanel: () => null }));
vi.mock('../src/components/form-panel.tsx', () => ({
  FormPanel: ({ children, footer }: { children?: ReactNode; footer?: ReactNode }) => (
    <div>
      {children}
      {footer}
    </div>
  ),
}));
vi.mock('../src/components/party-combobox.tsx', () => ({ PartyCombobox: () => null }));
vi.mock('../src/components/advance-open-hint.tsx', () => ({ AdvanceOpenHint: () => null }));
vi.mock('../src/components/two-factor.tsx', () => ({ StepUpPrompt: () => null }));
vi.mock('../src/lib/stream-hook.ts', () => ({
  SAFETY_POLL_MS: 300_000,
  pollEvery: () => false,
  useStreamLive: () => false,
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
const { AccountingOverviewPage } = await import('../src/routes/accounting-overview.tsx');
const { BankFeedsCard } = await import('../src/routes/bank-feeds.tsx');
const { CitEstimateCard } = await import('../src/routes/cit-estimate-card.tsx');
const { JournalVoucherFormPanel } = await import('../src/routes/journal-voucher.tsx');
const { OpeningBalancePage } = await import('../src/routes/opening-balance.tsx');
const { StaffAdvancesCard, StaffAdvancesTable } = await import('../src/routes/staff-advances-card.tsx');
const { UnusualEntriesCard, UnusualEntriesList } = await import('../src/routes/unusual-entries-card.tsx');
const { VoucherPrintPage } = await import('../src/routes/voucher-print.tsx');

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

function tagOf(html: string, testId: string): string {
  const at = html.indexOf(`data-testid="${testId}"`);
  expect(at, `${testId} should be rendered`).toBeGreaterThan(-1);
  return html.slice(html.lastIndexOf('<', at), html.indexOf('>', at) + 1);
}

const SAMPLE_UNUSUAL: FinanceUnusualEntries = {
  month: '2026-07',
  legalEntityId: 'le-1',
  regime: 'tt133',
  chartVersion: '2026.1',
  thresholds: { amountFactor: 3, amountMinDiff: '5000000', madFactor: 5, historyMonths: 6, minHistory: 6, offDayMinAmount: '5000000' },
  historyFrom: '2026-01-01',
  empty: false,
  hits: [
    {
      rule: 'amount_outlier',
      entryId: 'e-out',
      entryDate: '2026-07-04',
      sourceKind: 'invoice',
      description: 'Monthly electricity',
      amount: '48000000',
      partyId: 'p-1',
      partyName: 'Sao Mai Co.',
      accountCode: '642',
      accountName: 'Admin expense',
      groupAmount: '48000000',
      usual: '9000000',
      historyCount: 7,
      ratio: '5.3',
      direction: 'high',
      basis: null,
      day: null,
      control: null,
      invoiceNumber: null,
      otherEntryId: null,
      otherEntryDate: null,
    },
  ],
  moreHits: 0,
  reviewed: 0,
  reviewedHits: [],
};

const SAMPLE_ADVANCES: StaffAdvances = {
  asOf: '2026-12-06',
  legalEntityId: 'le-1',
  persons: [{ partyId: 'p-1', name: 'Nguyen An', balance: '600000', oldestDate: '2026-08-28', isOverdue: true, daysOpen: 100 }],
  total: '600000',
  unnamed: '0',
  overSettled: { count: 0, total: '0' },
  truncated: false,
};

describe('WCAG 2.5.3 Label in Name across Wave 7 screens (#12441)', () => {
  for (const locale of ['en', 'vi'] as const) {
    it(`keeps Unusual Entries accessible names starting verbatim with visible text in ${locale}`, () => {
      const messages = catalog(locale);
      const unusual = messages.financeOverview.unusual;
      expect(unusual.openLabel.startsWith(unusual.open)).toBe(true);
      expect(unusual.markLabel.startsWith(unusual.mark)).toBe(true);

      const html = renderToStaticMarkup(
        <QueryClientProvider client={new QueryClient()}>
          <IntlProvider locale={locale} messages={messages} timeZone="Asia/Ho_Chi_Minh">
            <UnusualEntriesList data={SAMPLE_UNUSUAL} notes={[]} slug="acme" canMark />
          </IntlProvider>
        </QueryClientProvider>,
      );

      const openMatch = /<a\b[^>]*aria-label="([^"]+)"[^>]*>([^<]+)<\/a>/.exec(html);
      const openLabel = openMatch?.[1];
      const openText = openMatch?.[2];
      expect(Boolean(openLabel && openText && openLabel.startsWith(openText)), `${locale} open voucher link label in name`).toBe(true);

      const markMatch = /<button\b[^>]*aria-label="([^"]+)"[^>]*>([^<]+)<\/button>/.exec(html);
      const markLabel = markMatch?.[1];
      const markText = markMatch?.[2];
      expect(Boolean(markLabel && markText && markLabel.startsWith(markText)), `${locale} mark reviewed button label in name`).toBe(true);
    });

    it(`keeps Staff Advances settle button accessible names starting verbatim with visible text in ${locale}`, () => {
      const messages = catalog(locale);
      const adv = messages.financeOverview.staffAdvances;
      expect(adv.proposeDocumentsFor.startsWith(adv.proposeDocuments)).toBe(true);
      expect(adv.settleJournalFor.startsWith(adv.settleJournal)).toBe(true);
      expect(adv.settleCashFor.startsWith(adv.settleCash)).toBe(true);

      const html = renderToStaticMarkup(
        <IntlProvider locale={locale} messages={messages} timeZone="Asia/Ho_Chi_Minh">
          <StaffAdvancesTable
            data={SAMPLE_ADVANCES}
            canSettle
            onPropose={() => undefined}
            onJournal={() => undefined}
            onCash={() => undefined}
          />
        </IntlProvider>,
      );

      const buttons = [...html.matchAll(/<button\b[^>]*aria-label="([^"]+)"[^>]*>([^<]+)<\/button>/g)];
      expect(buttons).toHaveLength(3);
      for (const match of buttons) {
        const ariaLabel = match[1];
        const visibleText = match[2];
        expect(Boolean(ariaLabel && visibleText && ariaLabel.startsWith(visibleText)), `${locale} staff advance button label in name`).toBe(true);
      }
    });
  }
});

describe('Wave 7 loading layout and live regions (#12441)', () => {
  const pending: ReadonlyArray<{ name: string; node: ReactNode; skeleton: string; live: string }> = [
    { name: 'Accounting Overview', node: <AccountingOverviewPage />, skeleton: 'accounting-overview-skeleton', live: 'accounting-overview-live-status' },
    { name: 'Staff Advances', node: <StaffAdvancesCard slug="acme" ready />, skeleton: 'staff-advances-skeleton', live: 'staff-advances-live-status' },
    { name: 'CIT Estimate', node: <CitEstimateCard slug="acme" ready />, skeleton: 'cit-estimate-skeleton', live: 'cit-estimate-live-status' },
    { name: 'Bank Feeds', node: <BankFeedsCard role="owner" layout="inline" />, skeleton: 'bank-feeds-skeleton', live: 'bank-feeds-live-status' },
    { name: 'Unusual Entries', node: <UnusualEntriesCard slug="acme" ready />, skeleton: 'unusual-entries-skeleton', live: 'unusual-entries-live-status' },
  ];

  for (const { name, node, skeleton, live } of pending) {
    it(`${name} holds a busy shimmer skeleton and keeps its polite live region mounted while pending`, () => {
      const html = renderPending(node);
      const tag = tagOf(html, skeleton);
      expect(tag).toContain('aria-busy="true"');
      expect(tag).toContain('accounting-shimmer');
      expect(html.slice(html.indexOf(`data-testid="${skeleton}"`))).toContain('data-slot="skeleton"');
      const status = tagOf(html, live);
      expect(status).toContain('role="status"');
      expect(status).toContain('aria-live="polite"');
    });
  }

  it('holds shimmer cards on Opening Balance while org role loads', () => {
    const html = renderPending(<OpeningBalancePage />);
    const tag = tagOf(html, 'opening-balance-skeleton');
    expect(tag).toContain('accounting-shimmer');
    expect(html.slice(html.indexOf('data-testid="opening-balance-skeleton"')).match(/aria-busy="true"/g)).toHaveLength(3);
  });

  it('holds a busy shimmer skeleton and keeps its polite live region mounted on Voucher Print while voucher loads', () => {
    const html = renderPending(<VoucherPrintPage />);
    const tag = tagOf(html, 'voucher-print-skeleton');
    expect(tag).toContain('aria-busy="true"');
    expect(tag).toContain('accounting-shimmer');
    expect(html.slice(html.indexOf('data-testid="voucher-print-skeleton"'))).toContain('data-slot="skeleton"');
    const status = tagOf(html, 'voucher-print-live-status');
    expect(status).toContain('role="status"');
    expect(status).toContain('aria-live="polite"');
  });

  it('mounts a polite live totals region and reveal class on Journal Voucher form', () => {
    const html = renderPending(<JournalVoucherFormPanel slug="acme" onClose={() => undefined} />);
    const status = tagOf(html, 'journal-voucher-live-totals');
    expect(status).toContain('role="status"');
    expect(status).toContain('aria-live="polite"');
    expect(html).toContain('accounting-entry-reveal');
  });
});

describe('Wave 7 routes: containment, motion, live regions, focus, forced-colors, and 44px mobile targets (#12441)', () => {
  const routes = [
    { file: 'accounting-overview.tsx', containers: 0, stacked: 0, shimmer: true, badge: true },
    { file: 'staff-advances-card.tsx', containers: 1, stacked: 1, shimmer: true, badge: false },
    { file: 'cit-estimate-card.tsx', containers: 0, stacked: 0, shimmer: true, badge: true },
    { file: 'journal-voucher.tsx', containers: 0, stacked: 0, shimmer: false, badge: false },
    { file: 'bank-feeds.tsx', containers: 2, stacked: 0, shimmer: true, badge: true },
    { file: 'opening-balance.tsx', containers: 1, stacked: 0, shimmer: true, badge: true },
    { file: 'voucher-print.tsx', containers: 1, stacked: 0, shimmer: true, badge: false },
    { file: 'unusual-entries-card.tsx', containers: 1, stacked: 0, shimmer: true, badge: false },
  ] as const;

  for (const { file, containers, stacked, shimmer, badge } of routes) {
    it(`${file} uses shared smoothness classes, safe outer containment, and preserves forced-colors outlines`, () => {
      const src = read(file);
      expect(src).toContain('accounting-entry-reveal');
      expect(src).toContain('accounting-panel-reveal');
      expect(src).toContain('role="status"');
      expect(src).toContain('aria-live="polite"');
      if (shimmer) expect(src).toContain('accounting-shimmer');
      if (badge) expect(src).toContain('accounting-status-badge');
      expect(src).not.toContain('transition-all');
      expect(src).not.toContain('outline-none');
      const wrapped = src.match(/<div className="accounting-table-region[^"]*">\s*<(?:DataTable|Table|ul)\b/g) ?? [];
      expect(wrapped).toHaveLength(containers);
      expect(src.match(/accounting-table-region/g) ?? []).toHaveLength(containers);
      expect(src.match(/accounting-stacked-cv/g) ?? []).toHaveLength(stacked);
    });

    it(`${file} keeps interactive controls >= 44px on mobile/coarse pointers and focus-visible rings on buttons and links`, () => {
      const src = read(file);
      for (const tag of findJsxTags(src, 'Button')) {
        expect(tag, `${file} Button mobile target`).toContain('min-h-11');
        expect(tag, `${file} Button coarse target`).toContain('pointer-coarse:min-h-11');
        expect(tag, `${file} Button focus ring`).toContain('focus-visible:ring-2');
      }
      for (const tag of findJsxTags(src, 'Link')) {
        expect(tag, `${file} Link mobile target`).toContain('min-h-11');
        expect(tag, `${file} Link coarse target`).toContain('pointer-coarse:min-h-11');
        expect(tag, `${file} Link focus ring`).toContain('focus-visible:ring-2');
      }
      for (const control of ['TabsTrigger', 'NativeSelect', 'Input', 'DateInput', 'AmountInput']) {
        for (const tag of findJsxTags(src, control)) {
          expect(tag, `${file} ${control} mobile target`).toContain('min-h-11');
          expect(tag, `${file} ${control} coarse target`).toContain('pointer-coarse:');
        }
      }
    });

    it(`${file} has no coworker chat control`, () => {
      const src = stripComments(read(file));
      expect(src).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)\b/i);
      expect(src).not.toMatch(/\bAsk\s+(Ly|Uy|Dy|My|Ty)\b/i);
    });
  }
});
