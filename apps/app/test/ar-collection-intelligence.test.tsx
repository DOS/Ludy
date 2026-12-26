// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Wave 20-1 (#12688): Adaptive AR collection intelligence & Customer Follow-Up Priority Queue:
// - Pure decimal.js customer grouping, weighted avg days overdue, chronic late payer badge, priority tier, cadence step
// - Global pack parity (book currency USD/GBP/EUR, email/wire cadence, zero Zalo OA / VietQR / TK 131 leaks) vs VN TT133/TT99 + VND zero-regression
// - Synchronous live-query formula-safe UTF-8 BOM RFC 4180 CRLF Priority Queue CSV export (searchInputRef.current.value)
// - Fail-closed orgMatchesSlug guard, [activeSlug, legalEntityId] state reset (including viewMode)
// - WCAG 2.5.3 Label in Name verbatim visible-text prefix in EN & VI, >= 44px mobile touch targets, focus-visible rings
// - 1:1 EN/VI i18n key & ICU placeholder parity, 100% AI-off deterministic, zero coworker chat UI, zero DOS/An Nhan branding.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReceivableReview } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider, OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { activeLocale, setActiveLocale } from '../src/i18n/runtime.ts';
import {
  arCollectionPriorityCsvFilename,
  buildArCollectionPriorityCsv,
  buildCustomerFollowUpQueue,
  filterCustomerFollowUpQueue,
  summarizeCustomerFollowUpQueue,
  type ArCollectionPriorityCsvLabels,
} from '../src/lib/ar-collection-intelligence.ts';
import { RECEIVABLE_REVIEW_CSV_UTF8_BOM } from '../src/lib/receivable-review-csv.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  slug: 'global-co',
  org: null as Record<string, unknown> | null,
  review: null as ReceivableReview | null,
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>();
  return {
    ...actual,
    useParams: () => ({ slug: testState.slug }),
    Link: ({
      children,
      to,
      params,
      className,
      'aria-label': ariaLabel,
      'data-testid': testId,
    }: {
      children?: ReactNode;
      to?: string;
      params?: Record<string, string>;
      className?: string;
      'aria-label'?: string;
      'data-testid'?: string;
    }) => {
      let href = to ?? '#';
      if (params) {
        for (const [k, v] of Object.entries(params)) {
          href = href.replace(`$${k}`, encodeURIComponent(v));
        }
      }
      return (
        <a href={href} className={className} aria-label={ariaLabel} data-testid={testId}>
          {children}
        </a>
      );
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const resolveData = (key: string): unknown => {
    switch (key) {
      case 'org.get':
        return testState.org;
      case 'financeReceivableReview.get':
        return testState.review;
      default:
        return null;
    }
  };
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const joined = path.join('.');
            return {
              queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
              queryFn: async () => resolveData(joined),
            };
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: testState.qc,
    apiFetch: async () => ({ blob: async () => new Blob(['xlsx']) }),
    getCurrentOrg: () => testState.slug,
    errorMessage: String,
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ReceivableReviewCard, ReceivableReviewTable } = await import('../src/routes/receivable-review-card.tsx');

const bandRow = (
  band: ReceivableReview['bands'][number]['band'],
  count: number,
  amount: string,
  referencePercent: string | null,
  referenceAmount: string | null,
) => ({ band, count, amount, referencePercent, referenceAmount });

const GLOBAL_USD_REVIEW: ReceivableReview = {
  asOf: '2026-12-31',
  legalEntityId: '0190a000-0000-7000-8000-000000000101',
  currency: 'USD',
  localizationPack: 'global',
  bands: [
    bandRow('not_due', 0, '0', null, null),
    bandRow('under_6_months', 4, '1350.30', null, null),
    bandRow('months_6_to_12', 1, '1000.20', '30', '300.06'),
    bandRow('years_1_to_2', 0, '0', '50', '0'),
    bandRow('years_2_to_3', 0, '0', '70', '0'),
    bandRow('years_3_plus', 0, '0', '100', '0'),
  ],
  invoices: [
    {
      documentId: 'g-1',
      partyId: 'party-acme',
      partyName: '=HYPERLINK("https://evil.example","Acme Corp")',
      series: 'INV',
      number: '1001',
      date: '2026-02-01',
      dueDate: '2026-03-03',
      amountDue: '1000.20',
      daysOverdue: 303,
      monthsOverdue: 9,
      band: 'months_6_to_12',
    },
    {
      documentId: 'g-1b',
      partyId: 'party-acme',
      partyName: '=HYPERLINK("https://evil.example","Acme Corp")',
      series: 'INV',
      number: '1002',
      date: '2026-11-21',
      dueDate: '2026-12-21',
      amountDue: '100.00',
      daysOverdue: 10,
      monthsOverdue: 0,
      band: 'under_6_months',
    },
    {
      documentId: 'g-2',
      partyId: 'party-north',
      partyName: 'Northwind Trading',
      series: 'INV',
      number: '2001',
      date: '2026-10-20',
      dueDate: '2026-11-19',
      amountDue: '500.10',
      daysOverdue: 42,
      monthsOverdue: 1,
      band: 'under_6_months',
    },
    {
      documentId: 'g-3',
      partyId: 'party-north',
      partyName: 'Northwind Trading',
      series: 'INV',
      number: '2002',
      date: '2026-10-28',
      dueDate: '2026-11-27',
      amountDue: '500.10',
      daysOverdue: 34,
      monthsOverdue: 1,
      band: 'under_6_months',
    },
    {
      documentId: 'g-4',
      partyId: 'party-beta',
      partyName: 'Beta Studios',
      series: 'INV',
      number: '3001',
      date: '2026-11-15',
      dueDate: '2026-12-15',
      amountDue: '250.10',
      daysOverdue: 16,
      monthsOverdue: 0,
      band: 'under_6_months',
    },
  ],
  overdueTotal: '2350.50',
  referenceTotal: '300.06',
  undated: '0',
  truncated: false,
};

const VN_VND_REVIEW: ReceivableReview = {
  asOf: '2026-12-31',
  legalEntityId: '0190a000-0000-7000-8000-000000000102',
  currency: 'VND',
  localizationPack: 'vn',
  bands: [
    bandRow('not_due', 0, '0', null, null),
    bandRow('under_6_months', 2, '15000000', null, null),
    bandRow('months_6_to_12', 0, '0', '30', '0'),
    bandRow('years_1_to_2', 0, '0', '50', '0'),
    bandRow('years_2_to_3', 0, '0', '70', '0'),
    bandRow('years_3_plus', 0, '0', '100', '0'),
  ],
  invoices: [
    {
      documentId: 'vn-1',
      partyId: 'vn-p1',
      partyName: 'Công ty TNHH Minh Ánh',
      series: '1C26TAA',
      number: '00091',
      date: '2026-09-01',
      dueDate: '2026-10-01',
      amountDue: '10000000',
      daysOverdue: 91,
      monthsOverdue: 3,
      band: 'under_6_months',
    },
    {
      documentId: 'vn-2',
      partyId: 'vn-p2',
      partyName: 'Hộ kinh doanh Hoàng Gia',
      series: '1C26TAA',
      number: '00120',
      date: '2026-11-20',
      dueDate: '2026-12-20',
      amountDue: '5000000',
      daysOverdue: 11,
      monthsOverdue: 0,
      band: 'under_6_months',
    },
  ],
  overdueTotal: '15000000',
  referenceTotal: '0',
  undated: '0',
  truncated: false,
};

const EN_PRIORITY_CSV_LABELS: ArCollectionPriorityCsvLabels = {
  headers: en.financeOverview.receivableReview.collectionIntelligence.csvHeaders,
  tierLabel: (tier) => en.financeOverview.receivableReview.collectionIntelligence.tier[tier],
  cadenceLabel: (step) => en.financeOverview.receivableReview.collectionIntelligence.cadence[step],
  channelLabel: (mode) =>
    mode === 'email_wire'
      ? en.financeOverview.receivableReview.collectionIntelligence.channelGlobal
      : en.financeOverview.receivableReview.collectionIntelligence.channelVn,
  booleanLabel: (flag) =>
    flag
      ? en.financeOverview.receivableReview.collectionIntelligence.booleanYes
      : en.financeOverview.receivableReview.collectionIntelligence.booleanNo,
  statusActiveLabel: en.financeOverview.receivableReview.collectionIntelligence.statusActive,
  pausedUntilLabel: (date) =>
    en.financeOverview.receivableReview.collectionIntelligence.pausedUntil.replace('{date}', date),
};

function renderStatic(node: ReactNode, locale: 'en' | 'vi' = 'en', currency = 'USD'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.qc}>
      <OrgCurrencyProvider currency={currency}>
        <I18nProvider>{node}</I18nProvider>
      </OrgCurrencyProvider>
    </QueryClientProvider>,
  );
}

async function flushDom(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 10));
}

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setInputValue(node: FakeDomNode, value: string): void {
  if (node.tagName === 'INPUT' && node.type === '') {
    node.type = 'search';
  }
  fakeValueSetter.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

describe('ar-collection-intelligence client helpers & formula-safe CSV (#12688)', () => {
  it('groups invoices by customer using pure decimal.js scoring and ranks critical/high exposure first', () => {
    const queue = buildCustomerFollowUpQueue(GLOBAL_USD_REVIEW.invoices, { isGlobal: true });
    expect(queue).toHaveLength(3);

    // 1st: Acme Corp (303d + 10d -> critical, chronic, escalate_call, email_wire; total = 1100.2, weighted = (1000.2*303 + 100*10)/1100.2 = 276.4)
    expect(queue[0]).toMatchObject({
      partyId: 'party-acme',
      overdueInvoiceCount: 2,
      totalOverdueExposure: '1100.2',
      weightedAvgDaysOverdue: '276.4',
      oldestDaysOverdue: 303,
      chronicLatePayer: true,
      priorityTier: 'critical',
      cadenceStep: 'escalate_call',
      channelMode: 'email_wire',
    });

    // Filtering by only Acme's 10-day invoice still preserves Acme's full critical/chronic score.
    const filteredToAcme10d = filterCustomerFollowUpQueue(queue, [GLOBAL_USD_REVIEW.invoices[1]!]);
    expect(filteredToAcme10d).toEqual([queue[0]]);

    // 2nd: Northwind Trading (2 invoices >= 30d: 500.10 @ 42d + 500.10 @ 34d -> weighted avg = 38 exact, chronic=true, high, final_3)
    expect(queue[1]).toMatchObject({
      partyId: 'party-north',
      overdueInvoiceCount: 2,
      invoicesOver30DaysCount: 2,
      totalOverdueExposure: '1000.2',
      weightedAvgDaysOverdue: '38',
      oldestDaysOverdue: 42,
      earliestDueDate: '2026-11-19',
      chronicLatePayer: true,
      priorityTier: 'high',
      cadenceStep: 'final_3',
      channelMode: 'email_wire',
    });

    // 3rd: Beta Studios (16d -> standard, firm_2)
    expect(queue[2]).toMatchObject({
      partyId: 'party-beta',
      overdueInvoiceCount: 1,
      totalOverdueExposure: '250.1',
      weightedAvgDaysOverdue: '16',
      chronicLatePayer: false,
      priorityTier: 'standard',
      cadenceStep: 'firm_2',
      channelMode: 'email_wire',
    });

    // Exact decimal.js portfolio summary (no JS float drift).
    const summary = summarizeCustomerFollowUpQueue(queue);
    expect(summary.customerCount).toBe(3);
    expect(summary.chronicLatePayerCount).toBe(2);
    expect(summary.criticalCount).toBe(1);
    expect(summary.highCount).toBe(1);
    expect(summary.standardCount).toBe(1);
    // 1100.2 + 1000.2 + 250.1 = 2350.5 exact.
    expect(summary.totalOverdueExposure).toBe('2350.5');

    // Boundary parity with domain engine: 44.95d chronic stays 'high' (unrounded < 45) and portfolio avoids double-rounding (10.225 -> 10.2).
    const boundaryQueue = buildCustomerFollowUpQueue([
      { ...GLOBAL_USD_REVIEW.invoices[0]!, documentId: 'b-1', partyId: 'p-4495', partyName: 'Boundary 4495', amountDue: '99', daysOverdue: 45 },
      { ...GLOBAL_USD_REVIEW.invoices[0]!, documentId: 'b-2', partyId: 'p-4495', partyName: 'Boundary 4495', amountDue: '1', daysOverdue: 40 },
    ]);
    expect(boundaryQueue[0]).toMatchObject({
      chronicLatePayer: true,
      weightedDaysNumerator: '4495',
      weightedAvgDaysOverdue: '45',
      priorityTier: 'high',
      cadenceStep: 'final_3',
    });

    const roundingQueue = buildCustomerFollowUpQueue([
      { ...GLOBAL_USD_REVIEW.invoices[0]!, documentId: 'r-1', partyId: 'p-a', partyName: 'Alpha', amountDue: '75', daysOverdue: 10 },
      { ...GLOBAL_USD_REVIEW.invoices[0]!, documentId: 'r-2', partyId: 'p-a', partyName: 'Alpha', amountDue: '25', daysOverdue: 11 },
      { ...GLOBAL_USD_REVIEW.invoices[0]!, documentId: 'r-3', partyId: 'p-b', partyName: 'Beta', amountDue: '80', daysOverdue: 10 },
      { ...GLOBAL_USD_REVIEW.invoices[0]!, documentId: 'r-4', partyId: 'p-b', partyName: 'Beta', amountDue: '20', daysOverdue: 11 },
    ]);
    expect(summarizeCustomerFollowUpQueue(roundingQueue).portfolioWeightedAvgDaysOverdue).toBe('10.2');

    // Collection pauses: pausedUntil === asOf (inclusive) demotes 120d overdue customer out of Critical/Escalate; expired pause stays Critical.
    const pausedInvoices = [
      {
        ...GLOBAL_USD_REVIEW.invoices[0]!,
        documentId: 'p-eq',
        partyId: 'party-paused-today',
        partyName: 'Paused Today Co',
        amountDue: '5000.00',
        daysOverdue: 120,
        pausedUntil: '2026-12-31',
      },
      {
        ...GLOBAL_USD_REVIEW.invoices[0]!,
        documentId: 'p-exp',
        partyId: 'party-expired-pause',
        partyName: 'Expired Pause Co',
        amountDue: '1000.00',
        daysOverdue: 120,
        pausedUntil: '2026-12-30',
      },
    ];
    const pausedQueue = buildCustomerFollowUpQueue(pausedInvoices, { isGlobal: true, asOf: '2026-12-31' });
    expect(pausedQueue.map((r) => [r.partyId, r.priorityTier, r.collectionPaused])).toEqual([
      ['party-expired-pause', 'critical', false],
      ['party-paused-today', 'watch', true],
    ]);
    const pausedSummary = summarizeCustomerFollowUpQueue(pausedQueue);
    expect(pausedSummary.criticalCount).toBe(1);
    expect(pausedSummary.watchCount).toBe(1);

    const pausedCsv = buildArCollectionPriorityCsv(pausedQueue, {
      asOf: '2026-12-31',
      currency: 'USD',
      labels: EN_PRIORITY_CSV_LABELS,
    });
    const pausedLines = pausedCsv.slice(1).split('\r\n').filter(Boolean);
    expect(pausedLines[1]).toContain('"Expired Pause Co","Critical","Yes","Active"');
    expect(pausedLines[1]).toContain('"Escalate: Direct call"');
    expect(pausedLines[2]).toContain('"Paused Today Co","Watch","Yes","Paused until 2026-12-31"');
    expect(pausedLines[2]).not.toContain('Escalate: Direct call');
  });

  it('builds formula-safe UTF-8 BOM RFC 4180 CRLF CSV neutralizing =, +, -, @, whitespace, and invisible Unicode', () => {
    const queue = buildCustomerFollowUpQueue(
      [
        {
          ...GLOBAL_USD_REVIEW.invoices[0]!,
          partyId: 'p-1',
          partyName: '\u200B=HYPERLINK("https://evil.example","Pay")',
        },
        {
          ...GLOBAL_USD_REVIEW.invoices[4]!,
          partyId: 'p-2',
          partyName: '  +CMD|"/C calc"!A0',
        },
      ],
      { isGlobal: true },
    );
    const csv = buildArCollectionPriorityCsv(queue, {
      asOf: '2026-12-31',
      currency: 'USD',
      labels: EN_PRIORITY_CSV_LABELS,
    });

    expect(csv.startsWith(RECEIVABLE_REVIEW_CSV_UTF8_BOM)).toBe(true);
    expect(csv.endsWith('\r\n')).toBe(true);
    const lines = csv.slice(1).split('\r\n').filter(Boolean);
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain('"\'\u200B=HYPERLINK(""https://evil.example"",""Pay"")"');
    expect(lines[1]).toContain('"USD",1000.2');
    expect(lines[1]).toContain('"Email / bank wire"');
    expect(lines[1]).not.toContain('Zalo');
    expect(lines[2]).toContain('"\'  +CMD|""/C calc""!A0"');

    expect(
      arCollectionPriorityCsvFilename({
        orgSlug: '../Global Co\u200B',
        asOf: '2026-12-31',
        band: 'months_6_to_12',
        filtered: true,
        partial: true,
      }),
    ).toBe('global-co-ar-collection-priority-2026-12-31-months-6-to-12-filtered-partial.csv');
  });
});

describe('ReceivableReviewCard Customer Follow-Up Priority Queue UI, Global parity, WCAG 2.5.3, and guards (#12688)', () => {
  const domHarness = createScopedDomHarness();
  let previousLocale: ReturnType<typeof activeLocale>;

  beforeEach(() => {
    previousLocale = activeLocale();
    setActiveLocale('en');
    testState.qc.clear();
    testState.slug = 'global-co';
    testState.org = {
      id: 'org-g',
      slug: 'global-co',
      name: 'Global Co',
      role: 'owner',
      localizationPack: 'global',
      baseCurrency: 'USD',
    };
    testState.review = GLOBAL_USD_REVIEW;
  });

  afterEach(async () => {
    setActiveLocale(previousLocale);
    vi.useRealTimers();
    vi.restoreAllMocks();
    await domHarness.teardownScopedDom();
  });

  it('renders Global Priority Queue with book currency, email/wire cadence, zero Zalo OA / VietQR / TK 131 leaks, and WCAG 2.5.3 links in EN & VI', () => {
    for (const locale of ['en', 'vi'] as const) {
      const html = renderStatic(
        <ReceivableReviewTable
          data={GLOBAL_USD_REVIEW}
          slug="global-co"
          isGlobalOrg
          bookCurrency="USD"
          viewMode="priority_queue"
          onViewModeChange={() => undefined}
        />,
        locale,
        'USD',
      );
      expect(html).toContain('data-testid="ar-collection-priority-queue"');
      expect(html).toContain('data-testid="ar-collection-tier-critical"');
      expect(html).toContain('data-testid="ar-collection-tier-high"');
      expect(html).toContain('data-testid="ar-collection-tier-standard"');
      expect(html).toContain('data-testid="ar-collection-chronic-badge"');
      expect(html).toContain('href="/global-co/payment-reminders"');
      expect(html).toContain(locale === 'vi' ? '1.100,20' : '$1,100.20');
      expect(html).toContain(locale === 'vi' ? '276,4' : '276.4');
      expect(html).not.toContain('data-testid="ar-collection-priority-truncated"');
      // Zero VN-only leaks on Global pack.
      expect(html).not.toContain('Zalo');
      expect(html).not.toContain('VietQR');
      expect(html).not.toContain('TK 131');
      // Zero coworker chat controls (DESIGN.md 1.1 / #1210) and zero DOS/An Nhan branding.
      expect(html).not.toContain('Hỏi Ly');
      expect(html).not.toContain('Ask Ly');
      expect(html).not.toContain('An Nhan');

      // WCAG 2.5.3 verbatim visible-text prefix + >= 44px touch targets on deep links.
      const linkMatches = [...html.matchAll(/<a[^>]*data-testid="ar-collection-open-reminders"[^>]*>([^<]+)<\/a>/g)];
      expect(linkMatches.length).toBe(3);
      for (const match of linkMatches) {
        const tag = match[0];
        const visibleText = match[1]!.trim();
        const ariaMatch = tag.match(/aria-label="([^"]+)"/);
        expect(ariaMatch).not.toBeNull();
        expect(ariaMatch![1]!.startsWith(visibleText)).toBe(true);
        expect(tag).toContain('min-h-11');
        expect(tag).toContain('pointer-coarse:min-h-11');
        expect(tag).toContain('focus-visible:ring-2');
      }
    }

    const truncatedHtml = renderStatic(
      <ReceivableReviewTable
        data={{ ...GLOBAL_USD_REVIEW, truncated: true }}
        slug="global-co"
        isGlobalOrg
        bookCurrency="USD"
        viewMode="priority_queue"
        onViewModeChange={() => undefined}
      />,
      'en',
      'USD',
    );
    expect(truncatedHtml).toContain('data-testid="ar-collection-priority-truncated"');

    // Paused 120d overdue customer (pausedUntil === asOf) renders Paused badge, Watch tier, and zero Critical/Escalate escalation.
    const pausedReviewHtml = renderStatic(
      <ReceivableReviewTable
        data={{
          ...GLOBAL_USD_REVIEW,
          invoices: [
            {
              ...GLOBAL_USD_REVIEW.invoices[0]!,
              partyId: 'party-paused',
              partyName: 'Agreed Plan LLC',
              daysOverdue: 120,
              pausedUntil: GLOBAL_USD_REVIEW.asOf,
            },
          ],
        }}
        slug="global-co"
        isGlobalOrg
        bookCurrency="USD"
        viewMode="priority_queue"
        onViewModeChange={() => undefined}
      />,
      'en',
      'USD',
    );
    expect(pausedReviewHtml).toContain('data-testid="ar-collection-paused-badge"');
    expect(pausedReviewHtml).toContain('data-testid="ar-collection-tier-watch"');
    expect(pausedReviewHtml).not.toContain('data-testid="ar-collection-tier-critical"');
    expect(pausedReviewHtml).not.toContain('Escalate: Direct call');
    expect(pausedReviewHtml).toContain('data-testid="ar-priority-summary-urgent">0</dd>');

    // VN org keeps Circular 48 + VND + Email / Zalo OA cadence parity.
    const vnHtml = renderStatic(
      <ReceivableReviewTable
        data={VN_VND_REVIEW}
        slug="vn-co"
        isGlobalOrg={false}
        bookCurrency="VND"
        viewMode="priority_queue"
        onViewModeChange={() => undefined}
      />,
      'vi',
      'VND',
    );
    expect(vnHtml).toContain('Thông tư 48/2019/TT-BTC');
    expect(vnHtml).toContain('Email / Zalo OA');
    expect(vnHtml).toContain('href="/vn-co/payment-reminders"');
    expect(vnHtml).toContain('Công ty TNHH Minh Ánh');
  });

  it('mounted DOM: toggles Priority Queue, enforces WCAG 2.5.3 on Priority CSV (normal & truncated, EN & VI), exports synchronous live-query formula-safe CSV, and resets on [slug, legalEntityId]', async () => {
    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    domHarness.setMountedRoot(root);

    const createdBlobs: Blob[] = [];
    const downloadedNames: string[] = [];
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const node = origCreateElement(tag) as unknown as FakeDomNode & {
        download?: string;
        click?: () => void;
      };
      if (tag.toLowerCase() === 'a') {
        node.click = () => {
          downloadedNames.push(node.download ?? '');
        };
      }
      return node as unknown as HTMLElement;
    }) as typeof document.createElement);
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      createdBlobs.push(blob as Blob);
      return 'blob:ar-priority-1';
    });
    URL.revokeObjectURL = vi.fn();

    const renderCard = (slug: string, legalEntityId: string, locale: 'en' | 'vi' = 'en') => {
      setActiveLocale(locale);
      return (
        <QueryClientProvider client={testState.qc}>
          <OrgCurrencyProvider currency="USD">
            <I18nProvider>
              <ReceivableReviewCard slug={slug} legalEntityId={legalEntityId} ready />
            </I18nProvider>
          </OrgCurrencyProvider>
        </QueryClientProvider>
      );
    };

    try {
      await act(async () => {
        root.render(renderCard('global-co', GLOBAL_USD_REVIEW.legalEntityId, 'en'));
        await flushDom();
      });

      const rootNode = container as unknown as FakeDomNode;
      // Default view is overdue invoices.
      expect(rootNode.querySelectorAll('[data-testid="receivable-review-row"]')).toHaveLength(5);
      expect(rootNode.querySelector('[data-testid="ar-collection-priority-queue"]')).toBeNull();

      // Switch to Customer Follow-Up Priority Queue.
      const priorityToggle = rootNode.querySelector('[data-testid="receivable-review-view-priority"]');
      expect(priorityToggle).not.toBeNull();
      await act(async () => {
        clickNode(priorityToggle!);
        await flushDom();
      });

      expect(rootNode.querySelectorAll('[data-testid="ar-collection-priority-row"]')).toHaveLength(3);
      expect(rootNode.querySelectorAll('[data-testid="ar-collection-chronic-badge"]')).toHaveLength(2);
      expect(rootNode.querySelector('[data-testid="ar-priority-summary-exposure"]')?.textContent).toContain('2,350.50');

      // Filtering by under_6_months band must NOT downgrade Acme Corp (has 303d in months_6_to_12 + 10d in under_6_months).
      const under6mChip = rootNode.querySelector('[data-testid="receivable-review-chip-under_6_months"]');
      expect(under6mChip).not.toBeNull();
      await act(async () => {
        clickNode(under6mChip!);
        await flushDom();
      });
      expect(rootNode.querySelectorAll('[data-testid="ar-collection-priority-row"]')).toHaveLength(3);
      expect(rootNode.querySelectorAll('[data-testid="ar-collection-tier-critical"]')).toHaveLength(1);
      expect(rootNode.querySelectorAll('[data-testid="ar-collection-chronic-badge"]')).toHaveLength(2);
      expect(rootNode.querySelector('[data-testid="ar-priority-summary-exposure"]')?.textContent).toContain('2,350.50');

      // Reset band filter before testing WCAG 2.5.3 and live-query CSV export.
      const clearFiltersBtn = rootNode.querySelector('[data-testid="receivable-review-clear-filters"]');
      expect(clearFiltersBtn).not.toBeNull();
      await act(async () => {
        clickNode(clearFiltersBtn!);
        await flushDom();
      });

      // WCAG 2.5.3 verbatim prefix check on Priority CSV button in EN (normal & truncated) and VI (normal & truncated).
      for (const truncated of [false, true]) {
        testState.review = { ...GLOBAL_USD_REVIEW, truncated };
        testState.qc.setQueryData(
          ['financeReceivableReview', 'get', { legalEntityId: GLOBAL_USD_REVIEW.legalEntityId }],
          testState.review,
        );
        for (const locale of ['en', 'vi'] as const) {
          await act(async () => {
            root.render(renderCard('global-co', GLOBAL_USD_REVIEW.legalEntityId, locale));
            await flushDom();
          });
          const priorityCsvBtn = rootNode.querySelector('[data-testid="receivable-review-export-priority-csv"]');
          expect(priorityCsvBtn, `Priority CSV button missing for ${locale} truncated=${truncated}`).not.toBeNull();
          const visibleText = (priorityCsvBtn!.textContent ?? '').trim();
          const ariaLabel = priorityCsvBtn!.getAttribute('aria-label') ?? '';
          expect(ariaLabel.startsWith(visibleText)).toBe(true);
          const className = priorityCsvBtn!.getAttribute('class') ?? '';
          expect(className).toContain('min-h-11');
          expect(className).toContain('pointer-coarse:min-h-11');
          expect(className).toContain('focus-visible:ring-2');
        }
      }

      // Restore non-truncated EN review and test synchronous same-tick live-query Priority CSV export.
      testState.review = GLOBAL_USD_REVIEW;
      testState.qc.setQueryData(
        ['financeReceivableReview', 'get', { legalEntityId: GLOBAL_USD_REVIEW.legalEntityId }],
        GLOBAL_USD_REVIEW,
      );
      await act(async () => {
        root.render(renderCard('global-co', GLOBAL_USD_REVIEW.legalEntityId, 'en'));
        await flushDom();
      });

      const searchInput = rootNode.querySelector('[data-testid="receivable-review-search"]');
      const exportPriorityBtn = rootNode.querySelector('[data-testid="receivable-review-export-priority-csv"]');
      expect(searchInput).not.toBeNull();
      expect(exportPriorityBtn).not.toBeNull();

      // Type "1002" (Acme's 10-day invoice) and click Export Priority CSV in the SAME act() tick:
      // must read searchInputRef.current.value synchronously AND preserve Acme's full critical/chronic score ($1100.2, 276.4d, escalate_call)!
      await act(async () => {
        setInputValue(searchInput!, '1002');
        clickNode(exportPriorityBtn!);
        await flushDom();
      });

      expect(createdBlobs).toHaveLength(1);
      const csvBytes = new Uint8Array(await createdBlobs[0]!.arrayBuffer());
      expect(Array.from(csvBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
      const csvText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(csvBytes);
      expect(csvText.startsWith(RECEIVABLE_REVIEW_CSV_UTF8_BOM)).toBe(true);
      const csvLines = csvText.slice(1).split('\r\n').filter(Boolean);
      expect(csvLines).toHaveLength(2);
      expect(csvLines[1]).toContain('"\'=HYPERLINK(""https://evil.example"",""Acme Corp"")"');
      expect(csvLines[1]).toContain('"Critical","Yes","Active",2,303,276.4');
      expect(csvLines[1]).toContain('"USD",1100.2,"Escalate: Direct call"');
      expect(csvLines[1]).not.toContain('Northwind Trading');
      expect(downloadedNames[0]).toBe('global-co-ar-collection-priority-2026-12-31-filtered.csv');
      expect(rootNode.querySelector('[data-testid="receivable-review-live-status"]')?.textContent).toContain('1');

      // Switch legalEntityId -> viewMode, searchQuery, and bandFilter must all reset to defaults.
      const nextEntityId = '0190a000-0000-7000-8000-000000000199';
      await act(async () => {
        root.render(renderCard('global-co', nextEntityId, 'en'));
        await flushDom();
      });
      expect(rootNode.querySelector('[data-testid="ar-collection-priority-queue"]')).toBeNull();
      expect(rootNode.querySelectorAll('[data-testid="receivable-review-row"]')).toHaveLength(5);
      expect(rootNode.querySelector('[data-testid="receivable-review-search"]')?.value ?? '').toBe('');

      // Re-open Priority Queue, then switch org slug -> must reset viewMode and fail closed if slug mismatches.
      const priorityToggle2 = rootNode.querySelector('[data-testid="receivable-review-view-priority"]');
      await act(async () => {
        clickNode(priorityToggle2!);
        await flushDom();
      });
      expect(rootNode.querySelector('[data-testid="ar-collection-priority-queue"]')).not.toBeNull();

      // Switch to mismatched slug first (fail-closed guard).
      await act(async () => {
        root.render(renderCard('other-org', nextEntityId, 'en'));
        await flushDom();
      });
      expect(rootNode.querySelector('[data-testid="receivable-review-skeleton"]')).not.toBeNull();
      expect(rootNode.querySelector('[data-testid="ar-collection-priority-queue"]')).toBeNull();
      expect(rootNode.querySelector('[data-testid="receivable-review-export-priority-csv"]')).toBeNull();
    } finally {
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });

  it('maintains 1:1 EN/VI i18n key parity, ICU placeholder parity, and zero em dashes under collectionIntelligence', () => {
    const flatten = (obj: Record<string, unknown>, prefix = ''): Array<[string, string]> =>
      Object.entries(obj)
        .flatMap(([k, v]) =>
          v && typeof v === 'object' && !Array.isArray(v)
            ? flatten(v as Record<string, unknown>, prefix ? `${prefix}.${k}` : k)
            : [[prefix ? `${prefix}.${k}` : k, String(v)] as [string, string]],
        )
        .sort(([a], [b]) => a.localeCompare(b));

    const enEntries = flatten(
      en.financeOverview.receivableReview.collectionIntelligence as unknown as Record<string, unknown>,
    );
    const viEntries = flatten(
      viMessages.financeOverview.receivableReview.collectionIntelligence as unknown as Record<string, unknown>,
    );

    expect(enEntries.map(([k]) => k)).toEqual(viEntries.map(([k]) => k));

    const extractPlaceholders = (text: string): string[] =>
      [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]!).sort();

    for (let i = 0; i < enEntries.length; i += 1) {
      const [key, enVal] = enEntries[i]!;
      const [, viVal] = viEntries[i]!;
      expect(extractPlaceholders(viVal), `ICU placeholders mismatch on ${key}`).toEqual(extractPlaceholders(enVal));
      expect(enVal, `Em dash forbidden in EN key ${key}`).not.toContain('\u2014');
      expect(viVal, `Em dash forbidden in VI key ${key}`).not.toContain('\u2014');
    }
  });
});
