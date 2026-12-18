// SPDX-License-Identifier: AGPL-3.0-only
// Internal quote editor and read-only detail view for optional line items and customer self-accept record (#9750).
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Quote } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'acme' }),
  Link: ({ children, ...rest }: { children?: unknown }) => <a {...(rest as object)}>{children as never}</a>,
}));

vi.mock('../src/components/linked-meetings.tsx', () => ({
  meetingsInstalled: () => false,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: client.current,
    errorMessage: (e: unknown) => String(e),
    apiFetch: () => Promise.reject(new Error('not fetched')),
  };
});

const { QuoteEditor } = await import('../src/components/deal-quotes.tsx');

const baseQuote = (over: Partial<Quote> = {}): Quote => ({
  id: '00000000-0000-4000-8000-000000000110',
  dealId: '00000000-0000-4000-8000-000000000010',
  dealTitle: 'Gói kế toán năm',
  partyId: '00000000-0000-4000-8000-000000000011',
  partyName: 'Công ty ABC',
  number: null,
  revision: 1,
  revisesId: null,
  status: 'draft',
  expired: false,
  validUntil: '2026-12-31',
  subtotal: '3000000',
  vatAmount: '300000',
  total: '3300000',
  lineCount: 2,
  sentAt: null,
  sentVia: null,
  firstViewedAt: null,
  version: 1,
  createdBy: '00000000-0000-4000-8000-000000000001',
  createdAt: '2026-11-15T02:00:00.000Z',
  updatedAt: '2026-11-15T02:00:00.000Z',
  actorOrigin: 'ui',
  tainted: false,
  notes: null,
  terms: null,
  buyer: null,
  lines: [
    {
      lineNo: 1,
      kind: 'item',
      description: 'Gói kế toán năm',
      unit: 'gói',
      quantity: '2',
      unitPrice: '1500000',
      discountPercent: '0',
      vatRate: '10%',
      amount: '3000000',
      vatAmount: '300000',
      stockItemId: null,
      optional: false,
      selected: true,
    },
    {
      lineNo: 2,
      kind: 'item',
      description: 'Đào tạo trực tiếp',
      unit: 'buổi',
      quantity: '1',
      unitPrice: '1000000',
      discountPercent: '0',
      vatRate: '10%',
      amount: '1000000',
      vatAmount: '100000',
      stockItemId: null,
      optional: true,
      selected: false,
    },
  ],
  links: [],
  ...over,
});

function renderEditor(quote: Quote, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <I18nProvider>
        <QuoteEditor quote={quote} canEdit sent={null} onSent={() => undefined} onClose={() => undefined} />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

describe('internal quote editor & detail for optional lines and self-accept (#9750)', () => {
  beforeEach(() => client.current.clear());

  it('shows the optional line toggle and selected-by-default toggle on drafts and excludes unselected lines from totals', () => {
    const html = renderEditor(baseQuote());
    expect(html).toContain('data-testid="quote-line-optional-1"');
    expect(html).toContain('data-testid="quote-line-optional-2"');
    expect(html).toContain('Mục tùy chọn');
    // Line 2 is optional so its "Chọn sẵn" toggle is shown; line 1 is mandatory so it has no selected toggle.
    expect(html).not.toContain('data-testid="quote-line-selected-1"');
    expect(html).toContain('data-testid="quote-line-selected-2"');
    expect(html).toContain('Chọn sẵn');
    // Totals sum selected lines only (3.300.000, excluding line 2's 1.100.000).
    const totalsBlock = html.slice(html.indexOf('data-testid="quote-totals"'), html.indexOf('</dl>'));
    expect(totalsBlock).toMatch(/3[.,]300[.,]000/);
    expect(totalsBlock).not.toMatch(/4[.,]400[.,]000/);
  });

  it('shows accepted optional line selection badges and customer self-accept record on an accepted quote', () => {
    const html = renderEditor(
      baseQuote({
        status: 'accepted',
        number: 'BG-2026-0009',
        sentAt: '2026-11-15T02:00:00.000Z',
        sentVia: 'link',
        acceptedByName: 'Trần Thị Lan',
        acceptedNote: 'Chọn gói cơ bản trước',
        acceptedAt: '2026-11-16T04:00:00.000Z',
        acceptedLineNos: [1],
      }),
    );
    expect(html).toContain('data-testid="quote-self-accepted-record"');
    expect(html).toContain('Trần Thị Lan');
    expect(html).toContain('Chọn gói cơ bản trước');
    expect(html).toContain('data-testid="quote-line-selection-state-2"');
    expect(html).toContain('Khách không chọn');
    expect(html).not.toContain('Hỏi Dy');
  });
});
