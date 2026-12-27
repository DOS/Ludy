// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Wave 18-4 (#12571):
// - Global pack parity (international ASC 326 / FRS 102 / IFRS for SMEs framing, book currency) vs VN Circular 48 zero-regression
// - Vietnamese-diacritic-insensitive customer/invoice search, aging-band filter chips, exact decimal.js KPI strip
// - Synchronous live-query CSV export (zero deferred-query lag), UTF-8 BOM + RFC 4180 CRLF, formula injection neutralization
// - WCAG 2.5.3 Label in Name verbatim prefix on Export CSV buttons in BOTH EN and VI (normal & truncated)
// - Fail-closed orgMatchesSlug guard, [slug, legalEntityId] filter reset, >= 44px mobile touch targets, zero coworker chat UI.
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
  RECEIVABLE_REVIEW_CSV_REVOKE_DELAY_MS,
  RECEIVABLE_REVIEW_CSV_UTF8_BOM,
  buildReceivableReviewCsv,
  downloadReceivableReviewCsv,
  escapeReceivableReviewCsvCell,
  filterReceivableReviewInvoices,
  formatReceivableReviewDecimalCell,
  neutralizeReceivableReviewCsvFormula,
  normalizeReceivableReviewSearchText,
  receivableReviewCsvFilename,
  sanitizeReceivableReviewCsvFilename,
  summarizeReceivableReviewInvoices,
  type ReceivableReviewCsvLabels,
} from '../src/lib/receivable-review-csv.ts';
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

const { ReceivableReviewCard } = await import('../src/routes/receivable-review-card.tsx');

const bandRow = (
  band: ReceivableReview['bands'][number]['band'],
  count: number,
  amount: string,
  referencePercent: string | null,
  referenceAmount: string | null,
) => ({ band, count, amount, referencePercent, referenceAmount });

const GLOBAL_USD_REVIEW: ReceivableReview = {
  asOf: '2026-12-31',
  legalEntityId: '0190a000-0000-7000-8000-000000000001',
  currency: 'USD',
  localizationPack: 'global',
  bands: [
    bandRow('not_due', 1, '50.00', null, null),
    bandRow('under_6_months', 1, '125.10', null, null),
    bandRow('months_6_to_12', 1, '1000.20', '30', '300.06'),
    bandRow('years_1_to_2', 0, '0', '50', '0'),
    bandRow('years_2_to_3', 0, '0', '70', '0'),
    bandRow('years_3_plus', 1, '2000.05', '100', '2000.05'),
  ],
  invoices: [
    {
      documentId: 'doc-1',
      partyId: 'party-1',
      partyName: '=HYPERLINK("https://evil.example","Acme Corp")',
      series: 'INV',
      number: '1001',
      date: '2022-01-01',
      dueDate: '2022-01-31',
      amountDue: '2000.05',
      daysOverdue: 1795,
      monthsOverdue: 59,
      band: 'years_3_plus',
    },
    {
      documentId: 'doc-2',
      partyId: 'party-2',
      partyName: 'Đông Dương Trading',
      series: 'INV',
      number: '2042',
      date: '2026-02-01',
      dueDate: '2026-03-03',
      amountDue: '1000.20',
      daysOverdue: 303,
      monthsOverdue: 9,
      band: 'months_6_to_12',
    },
    {
      documentId: 'doc-3',
      partyId: 'party-2',
      partyName: 'Đông Dương Trading',
      series: '',
      number: 'OPEN-7',
      date: '2026-10-01',
      dueDate: '2026-11-01',
      amountDue: '125.10',
      daysOverdue: 60,
      monthsOverdue: 1,
      band: 'under_6_months',
      opening: true,
    },
  ],
  overdueTotal: '3125.35',
  referenceTotal: '2300.11',
  undated: '0',
  truncated: false,
};

const VN_VND_REVIEW: ReceivableReview = {
  asOf: '2026-12-31',
  legalEntityId: '0190a000-0000-7000-8000-000000000002',
  currency: 'VND',
  localizationPack: 'vn',
  bands: [
    bandRow('not_due', 0, '0', null, null),
    bandRow('under_6_months', 1, '1000000', null, null),
    bandRow('months_6_to_12', 1, '5000000', '30', '1500000'),
    bandRow('years_1_to_2', 0, '0', '50', '0'),
    bandRow('years_2_to_3', 0, '0', '70', '0'),
    bandRow('years_3_plus', 0, '0', '100', '0'),
  ],
  invoices: [
    {
      documentId: 'vn-doc-1',
      partyId: 'vn-p-1',
      partyName: 'Công ty TNHH Minh Ánh',
      series: '1C26TAA',
      number: '00088',
      date: '2026-02-01',
      dueDate: '2026-03-03',
      amountDue: '5000000',
      daysOverdue: 303,
      monthsOverdue: 9,
      band: 'months_6_to_12',
    },
    {
      documentId: 'vn-doc-2',
      partyId: 'vn-p-2',
      partyName: 'Hộ kinh doanh Hoàng Gia',
      series: '1C26TAA',
      number: '00120',
      date: '2026-11-01',
      dueDate: '2026-12-01',
      amountDue: '1000000',
      daysOverdue: 30,
      monthsOverdue: 0,
      band: 'under_6_months',
    },
  ],
  overdueTotal: '6000000',
  referenceTotal: '1500000',
  undated: '0',
  truncated: false,
};

const EN_CSV_LABELS: ReceivableReviewCsvLabels = {
  headers: en.financeOverview.receivableReview.csvHeaders,
  bandLabel: (band) => en.financeOverview.receivableReview.band[band],
  invoiceLabel: (inv) =>
    inv.opening
      ? en.financeOverview.receivableReview.openingInvoiceName.replace('{number}', inv.number)
      : `${inv.series} ${inv.number}`.trim(),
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

describe('receivable-review-csv helpers (#12571)', () => {
  it('normalizes Vietnamese diacritics and filters by customer, invoice, opening label, and band', () => {
    expect(normalizeReceivableReviewSearchText('  Đông Dương   Hóa đơn  ')).toBe('dong duong hoa don');

    const byCustomer = filterReceivableReviewInvoices(GLOBAL_USD_REVIEW.invoices, { query: 'dong duong' });
    expect(byCustomer.map((i) => i.documentId)).toEqual(['doc-2', 'doc-3']);

    const byCustomerAndBand = filterReceivableReviewInvoices(GLOBAL_USD_REVIEW.invoices, {
      query: 'dong duong',
      band: 'months_6_to_12',
    });
    expect(byCustomerAndBand.map((i) => i.documentId)).toEqual(['doc-2']);

    const byOpening = filterReceivableReviewInvoices(GLOBAL_USD_REVIEW.invoices, {
      query: 'opening open-7',
      formatInvoiceLabel: EN_CSV_LABELS.invoiceLabel,
    });
    expect(byOpening.map((i) => i.documentId)).toEqual(['doc-3']);
  });

  it('computes exact decimal.js filtered overdue exposure and reference allowance with zero float drift', () => {
    // Classic JS float trap: 0.1 + 0.2 = 0.30000000000000004 in IEEE-754.
    const summary = summarizeReceivableReviewInvoices(
      [
        { ...GLOBAL_USD_REVIEW.invoices[1]!, documentId: 'a', partyId: 'p1', amountDue: '0.10', band: 'months_6_to_12' },
        { ...GLOBAL_USD_REVIEW.invoices[1]!, documentId: 'b', partyId: 'p1', amountDue: '0.20', band: 'months_6_to_12' },
        { ...GLOBAL_USD_REVIEW.invoices[0]!, documentId: 'c', partyId: 'p2', amountDue: '1000.30', band: 'months_6_to_12' },
      ],
      GLOBAL_USD_REVIEW.bands,
    );
    expect(summary.invoiceCount).toBe(3);
    expect(summary.customerCount).toBe(2);
    expect(summary.overdueExposure).toBe('1000.6');
    // (0.10 + 0.20 + 1000.30) * 30% = 300.18 exact.
    expect(summary.referenceAllowance).toBe('300.18');
  });

  it('neutralizes spreadsheet formula injection including leading whitespace and invisible Unicode format chars', () => {
    expect(neutralizeReceivableReviewCsvFormula('=SUM(A1)')).toBe("'=SUM(A1)");
    expect(neutralizeReceivableReviewCsvFormula('+1+2')).toBe("'+1+2");
    expect(neutralizeReceivableReviewCsvFormula('-100')).toBe("'-100");
    expect(neutralizeReceivableReviewCsvFormula('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(neutralizeReceivableReviewCsvFormula('   =CMD()')).toBe("'   =CMD()");
    expect(neutralizeReceivableReviewCsvFormula('\u200B=CMD()')).toBe("'\u200B=CMD()");
    expect(neutralizeReceivableReviewCsvFormula('\t=1+1')).toBe("'\t=1+1");
    expect(neutralizeReceivableReviewCsvFormula('Acme Corp')).toBe('Acme Corp');

    expect(escapeReceivableReviewCsvCell('=HYPERLINK("https://x","y")')).toBe('"\'=HYPERLINK(""https://x"",""y"")"');
    expect(formatReceivableReviewDecimalCell('1000.20')).toBe('1000.2');
    expect(formatReceivableReviewDecimalCell('=1+1')).toBe('"\'=1+1"');
  });

  it('builds UTF-8 BOM RFC 4180 CRLF CSV and sanitizes filenames with deferred revokeObjectURL', async () => {
    const csv = buildReceivableReviewCsv(GLOBAL_USD_REVIEW.invoices, {
      asOf: GLOBAL_USD_REVIEW.asOf,
      currency: 'USD',
      bands: GLOBAL_USD_REVIEW.bands,
      labels: EN_CSV_LABELS,
    });
    expect(csv.startsWith(RECEIVABLE_REVIEW_CSV_UTF8_BOM)).toBe(true);
    expect(csv.endsWith('\r\n')).toBe(true);
    const lines = csv.slice(1).split('\r\n').filter(Boolean);
    expect(lines).toHaveLength(4);
    expect(lines[1]).toContain('"\'=HYPERLINK(""https://evil.example"",""Acme Corp"")"');
    expect(lines[1]).toContain('"USD",2000.05,100,2000.05');
    expect(lines[2]).toContain('"Đông Dương Trading","INV 2042"');
    expect(lines[2]).toContain('"USD",1000.2,30,300.06');

    expect(
      receivableReviewCsvFilename({
        orgSlug: '../Global Co',
        asOf: '2026-12-31',
        band: 'years_3_plus',
        partial: true,
      }),
    ).toBe('global-co-receivable-review-2026-12-31-years-3-plus-partial.csv');
    expect(sanitizeReceivableReviewCsvFilename('../../evil\u200B.csv')).toBe('evil.csv');

    vi.useFakeTimers();
    const dom = createScopedDomHarness();
    dom.installScopedDom();
    const revoked: string[] = [];
    const clickedDownloads: string[] = [];
    const origCreateElement = document.createElement.bind(document);
    const createElementSpy = vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const el = origCreateElement(tag) as unknown as FakeDomNode & {
        download?: string;
        click?: () => void;
      };
      if (tag.toLowerCase() === 'a') {
        el.click = () => {
          clickedDownloads.push(el.download ?? '');
        };
      }
      return el as unknown as HTMLElement;
    }) as typeof document.createElement);
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:rr-1');
    URL.revokeObjectURL = vi.fn((u: string) => {
      revoked.push(u);
    });
    try {
      expect(downloadReceivableReviewCsv('../test.csv', csv)).toBe(true);
      expect(clickedDownloads).toEqual(['test.csv']);
      expect(revoked).toEqual([]);
      vi.advanceTimersByTime(RECEIVABLE_REVIEW_CSV_REVOKE_DELAY_MS);
      expect(revoked).toEqual(['blob:rr-1']);
    } finally {
      createElementSpy.mockRestore();
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
      vi.useRealTimers();
      await dom.teardownScopedDom();
    }
  });
});

describe('ReceivableReviewCard Global parity, search/filter, CSV, WCAG 2.5.3, and orgMatchesSlug guard (#12571)', () => {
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

  it('shows international ASC 326 / FRS 102 / IFRS for SMEs framing on Global orgs and keeps VN Circular 48 wording intact', () => {
    testState.qc.setQueryData(['org', 'get'], testState.org);
    testState.qc.setQueryData(['financeReceivableReview', 'get', { legalEntityId: GLOBAL_USD_REVIEW.legalEntityId }], GLOBAL_USD_REVIEW);

    const globalHtml = renderStatic(
      <ReceivableReviewCard legalEntityId={GLOBAL_USD_REVIEW.legalEntityId} ready />,
      'en',
      'USD',
    );
    expect(globalHtml).toContain('ASC 326');
    expect(globalHtml).toContain('FRS 102');
    expect(globalHtml).toContain('IFRS for SMEs');
    expect(globalHtml).not.toContain('Circular 48');
    expect(globalHtml).not.toContain('Thông tư 48');
    expect(globalHtml).toContain('$3,125.35');
    expect(globalHtml).toContain('data-testid="receivable-review-kpi-strip"');
    expect(globalHtml).toContain('data-testid="receivable-review-export-csv"');
    // Zero coworker chat UI (Vy-only).
    expect(globalHtml).not.toContain('Hỏi Ly');
    expect(globalHtml).not.toContain('Ask Ly');

    // VN org keeps Circular 48 Art. 6 wording and VND zero-regression.
    testState.qc.clear();
    testState.slug = 'vn-co';
    testState.org = {
      id: 'org-vn',
      slug: 'vn-co',
      name: 'VN Co',
      role: 'owner',
      localizationPack: 'vn',
      baseCurrency: 'VND',
    };
    testState.review = VN_VND_REVIEW;
    testState.qc.setQueryData(['org', 'get'], testState.org);
    testState.qc.setQueryData(['financeReceivableReview', 'get', { legalEntityId: VN_VND_REVIEW.legalEntityId }], VN_VND_REVIEW);

    const vnHtml = renderStatic(
      <ReceivableReviewCard legalEntityId={VN_VND_REVIEW.legalEntityId} ready />,
      'vi',
      'VND',
    );
    expect(vnHtml).toContain('Thông tư 48/2019/TT-BTC');
    expect(vnHtml).not.toContain('ASC 326');
    expect(vnHtml).toContain('Công ty TNHH Minh Ánh');
  });

  it('enforces WCAG 2.5.3 Label in Name verbatim prefix on Export CSV buttons in BOTH EN and VI (normal & truncated)', () => {
    for (const truncated of [false, true]) {
      const payload = { ...GLOBAL_USD_REVIEW, truncated };
      for (const locale of ['en', 'vi'] as const) {
        testState.qc.clear();
        testState.qc.setQueryData(['org', 'get'], testState.org);
        testState.qc.setQueryData(['financeReceivableReview', 'get', { legalEntityId: payload.legalEntityId }], payload);
        const html = renderStatic(
          <ReceivableReviewCard legalEntityId={payload.legalEntityId} ready />,
          locale,
          'USD',
        );
        const btnMatch = html.match(/<button[^>]*data-testid="receivable-review-export-csv"[^>]*>([^<]+)<\/button>/);
        expect(btnMatch, `Export CSV button missing for ${locale} truncated=${truncated}`).not.toBeNull();
        const tag = btnMatch![0];
        const visibleText = btnMatch![1]!.trim();
        const ariaMatch = tag.match(/aria-label="([^"]+)"/);
        expect(ariaMatch).not.toBeNull();
        const ariaLabel = ariaMatch![1]!;
        expect(ariaLabel.startsWith(visibleText)).toBe(true);
        // Mobile >= 44px touch target class present.
        expect(tag).toContain('min-h-11');
        expect(tag).toContain('pointer-coarse:min-h-11');
      }
    }
  });

  it('enforces fail-closed orgMatchesSlug guard when cached org slug mismatches active route slug or org is missing', () => {
    // Cached Global org while route switched to a VN slug must NOT leak Global caution, USD, or rows.
    testState.slug = 'vn-switched';
    testState.org = {
      id: 'org-g',
      slug: 'global-co',
      name: 'Global Co',
      role: 'owner',
      localizationPack: 'global',
      baseCurrency: 'USD',
    };
    testState.qc.setQueryData(['org', 'get'], testState.org);
    testState.qc.setQueryData(['financeReceivableReview', 'get', { legalEntityId: GLOBAL_USD_REVIEW.legalEntityId }], GLOBAL_USD_REVIEW);

    const mismatchedHtml = renderStatic(
      <ReceivableReviewCard legalEntityId={GLOBAL_USD_REVIEW.legalEntityId} ready />,
      'en',
      'USD',
    );
    expect(mismatchedHtml).toContain('data-testid="receivable-review-skeleton"');
    expect(mismatchedHtml).not.toContain('ASC 326');
    expect(mismatchedHtml).not.toContain('INV 1001');
    expect(mismatchedHtml).not.toContain('data-testid="receivable-review-export-csv"');

    // Missing org.data also fails closed.
    testState.qc.clear();
    const missingOrgHtml = renderStatic(
      <ReceivableReviewCard legalEntityId={GLOBAL_USD_REVIEW.legalEntityId} ready />,
      'en',
      'USD',
    );
    expect(missingOrgHtml).toContain('data-testid="receivable-review-skeleton"');
    expect(missingOrgHtml).not.toContain('INV 1001');
  });

  it('mounted DOM: filters by search and aging band chips, updates decimal.js KPI, exports synchronous formula-safe CSV, and resets on [slug, legalEntityId] change', async () => {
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
      return 'blob:rr-export';
    });
    URL.revokeObjectURL = vi.fn();

    const renderCard = (slug: string, legalEntityId: string) => (
      <QueryClientProvider client={testState.qc}>
        <OrgCurrencyProvider currency="USD">
          <I18nProvider>
            <ReceivableReviewCard slug={slug} legalEntityId={legalEntityId} ready />
          </I18nProvider>
        </OrgCurrencyProvider>
      </QueryClientProvider>
    );

    try {
      await act(async () => {
        root.render(renderCard('global-co', GLOBAL_USD_REVIEW.legalEntityId));
        await flushDom();
      });

      const rootNode = container as unknown as FakeDomNode;
      expect(rootNode.querySelectorAll('[data-testid="receivable-review-row"]')).toHaveLength(3);
      expect(rootNode.querySelector('[data-testid="receivable-review-kpi-exposure"]')?.textContent).toContain('3,125.35');
      expect(rootNode.querySelector('[data-testid="receivable-review-kpi-reference"]')?.textContent).toContain('2,300.11');

      // Filter by aging band chip (months_6_to_12).
      const chip6to12 = rootNode.querySelector('[data-testid="receivable-review-chip-months_6_to_12"]');
      expect(chip6to12).not.toBeNull();
      await act(async () => {
        clickNode(chip6to12!);
        await flushDom();
      });
      expect(rootNode.querySelectorAll('[data-testid="receivable-review-row"]')).toHaveLength(1);
      expect(rootNode.querySelector('[data-testid="receivable-review-kpi-exposure"]')?.textContent).toContain('1,000.20');
      expect(rootNode.querySelector('[data-testid="receivable-review-kpi-reference"]')?.textContent).toContain('300.06');

      // Reset to All overdue and test synchronous CSV export against live input (same tick!).
      const clearBtn = rootNode.querySelector('[data-testid="receivable-review-clear-filters"]');
      expect(clearBtn).not.toBeNull();
      await act(async () => {
        clickNode(clearBtn!);
        await flushDom();
      });
      expect(rootNode.querySelectorAll('[data-testid="receivable-review-row"]')).toHaveLength(3);

      const searchInput = rootNode.querySelector('[data-testid="receivable-review-search"]');
      const exportBtn = rootNode.querySelector('[data-testid="receivable-review-export-csv"]');
      expect(searchInput).not.toBeNull();
      expect(exportBtn).not.toBeNull();

      // Type "acme" and click Export CSV in the SAME act() tick: must synchronously export only Acme Corp (formula-neutralized!).
      await act(async () => {
        setInputValue(searchInput!, 'acme');
        clickNode(exportBtn!);
        await flushDom();
      });

      expect(createdBlobs).toHaveLength(1);
      // Blob.prototype.text() strips UTF-8 BOM per WHATWG Encoding Standard, so inspect raw bytes + ignoreBOM decoder.
      const csvBytes = new Uint8Array(await createdBlobs[0]!.arrayBuffer());
      expect(Array.from(csvBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
      const csvText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(csvBytes);
      expect(csvText.startsWith(RECEIVABLE_REVIEW_CSV_UTF8_BOM)).toBe(true);
      const csvLines = csvText.slice(1).split('\r\n').filter(Boolean);
      expect(csvLines).toHaveLength(2);
      expect(csvLines[1]).toContain('"\'=HYPERLINK(""https://evil.example"",""Acme Corp"")"');
      expect(csvLines[1]).not.toContain('Đông Dương Trading');
      expect(downloadedNames[0]).toBe('global-co-receivable-review-2026-12-31.csv');

      // Select a band filter AND keep search active, then switch legalEntityId -> both must reset cleanly.
      const bandChipBeforeEntitySwitch = rootNode.querySelector('[data-testid="receivable-review-chip-months_6_to_12"]');
      expect(bandChipBeforeEntitySwitch).not.toBeNull();
      await act(async () => {
        clickNode(bandChipBeforeEntitySwitch!);
        await flushDom();
      });
      expect(rootNode.querySelector('[data-testid="receivable-review-chip-months_6_to_12"]')?.getAttribute('aria-pressed')).toBe('true');

      const nextEntityId = '0190a000-0000-7000-8000-000000000099';
      await act(async () => {
        root.render(renderCard('global-co', nextEntityId));
        await flushDom();
      });
      const searchAfterEntitySwitch = rootNode.querySelector('[data-testid="receivable-review-search"]');
      expect(searchAfterEntitySwitch?.value ?? '').toBe('');
      expect(rootNode.querySelector('[data-testid="receivable-review-chip-all"]')?.getAttribute('aria-pressed')).toBe('true');
      expect(rootNode.querySelectorAll('[data-testid="receivable-review-row"]')).toHaveLength(3);

      // Select a band filter + search query, then switch org slug -> both must reset cleanly as well.
      const searchForSlugTest = rootNode.querySelector('[data-testid="receivable-review-search"]');
      const chipForSlugTest = rootNode.querySelector('[data-testid="receivable-review-chip-years_3_plus"]');
      await act(async () => {
        setInputValue(searchForSlugTest!, 'acme');
        clickNode(chipForSlugTest!);
        await flushDom();
      });
      expect(rootNode.querySelectorAll('[data-testid="receivable-review-row"]')).toHaveLength(1);

      testState.slug = 'global-co-2';
      testState.org = {
        id: 'org-g2',
        slug: 'global-co-2',
        name: 'Global Co 2',
        role: 'owner',
        localizationPack: 'global',
        baseCurrency: 'USD',
      };
      testState.qc.setQueryData(['org', 'get'], testState.org);
      await act(async () => {
        root.render(renderCard('global-co-2', nextEntityId));
        await flushDom();
      });
      expect(rootNode.querySelector('[data-testid="receivable-review-search"]')?.value ?? '').toBe('');
      expect(rootNode.querySelector('[data-testid="receivable-review-chip-all"]')?.getAttribute('aria-pressed')).toBe('true');
      expect(rootNode.querySelectorAll('[data-testid="receivable-review-row"]')).toHaveLength(3);
    } finally {
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });

  it('keeps en.ts and vi.ts receivableReview message keys in full parity', () => {
    const collectKeys = (obj: Record<string, unknown>, prefix = ''): string[] =>
      Object.entries(obj)
        .flatMap(([k, v]) =>
          v && typeof v === 'object' && !Array.isArray(v)
            ? collectKeys(v as Record<string, unknown>, prefix ? `${prefix}.${k}` : k)
            : [prefix ? `${prefix}.${k}` : k],
        )
        .sort();

    expect(collectKeys(en.financeOverview.receivableReview as unknown as Record<string, unknown>)).toEqual(
      collectKeys(viMessages.financeOverview.receivableReview as unknown as Record<string, unknown>),
    );
  });
});
