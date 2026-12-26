// SPDX-License-Identifier: AGPL-3.0-only
// UI render and i18n checks for reusable CRM quote item presets (#9084):
// verifies preset picker, preset management dialog, and priceFrom.preset copy in VI and EN.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { QUOTE_PRESET_PAGE_SIZE, QUOTE_PRICE_FROM, type QuotePreset } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { en as enMessages } from '../src/i18n/messages/en.ts';

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: [...path, opts?.input ?? null],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      crm: {
        quotes: {
          presets: {
            create: async () => ({}),
            update: async () => ({}),
            archive: async () => ({}),
          },
        },
      },
    },
    queryClient: state.client,
    errorMessage: (e: unknown) => String(e),
  };
});

const { QuotePresetPicker, QuotePresetsDialog } = await import('../src/components/quote-presets-dialog.tsx');

const samplePresets: QuotePreset[] = [
  {
    id: '0192c6a0-7b3e-7c1d-8a4f-2b9d3c5e6f71',
    name: 'Gói kế toán tháng SME',
    description: 'Dịch vụ kê khai thuế và báo cáo tháng',
    unit: 'tháng',
    unitPrice: '2500000',
    vatRate: '10%',
    reorderCycleDays: null,
    active: true,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  },
];

describe('CRM quote item presets UI (#9084)', () => {
  it('renders QuotePresetPicker with active presets in select and empty hint when none exist', () => {
    setActiveLocale('vi');
    state.client.clear();
    const emptyHtml = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <I18nProvider>
          <QuotePresetPicker room={10} canEdit onInsert={() => undefined} onOpenManage={() => undefined} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(emptyHtml).toContain(viMessages.quotes.presets.pickEmpty);
    expect(emptyHtml).toContain('data-testid="quote-presets-manage-open"');

    state.client.setQueryData(
      ['crm', 'quotes', 'presets', 'list', { includeArchived: false, limit: QUOTE_PRESET_PAGE_SIZE + 1, offset: 0 }],
      samplePresets,
    );
    const populatedHtml = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <I18nProvider>
          <QuotePresetPicker room={10} canEdit onInsert={() => undefined} onOpenManage={() => undefined} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(populatedHtml).toContain('data-testid="quote-preset-picker-search"');
    expect(populatedHtml).toContain('data-testid="quote-preset-select"');
    expect(populatedHtml).toContain('Gói kế toán tháng SME');
    expect(populatedHtml).not.toContain('data-testid="quote-preset-picker-next"');

    // Orgs with > QUOTE_PRESET_PAGE_SIZE active presets paginate cleanly and expose prev/next controls (#9188).
    const pagedPresets: QuotePreset[] = Array.from({ length: QUOTE_PRESET_PAGE_SIZE + 1 }, (_, idx) => ({
      ...samplePresets[0]!,
      id: `0192c6a0-7b3e-7c1d-8a4f-${String(idx).padStart(12, '0')}`,
      name: `Preset ${idx + 1}`,
    }));
    state.client.setQueryData(
      ['crm', 'quotes', 'presets', 'list', { includeArchived: false, limit: QUOTE_PRESET_PAGE_SIZE + 1, offset: 0 }],
      pagedPresets,
    );
    const pagedHtml = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <I18nProvider>
          <QuotePresetPicker room={10} canEdit onInsert={() => undefined} onOpenManage={() => undefined} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(pagedHtml).toContain('data-testid="quote-preset-picker-search"');
    expect(pagedHtml).toContain('data-testid="quote-preset-picker-prev"');
    expect(pagedHtml).toContain('data-testid="quote-preset-picker-next"');
    expect(pagedHtml).toContain(`Preset ${QUOTE_PRESET_PAGE_SIZE}`);
    expect(pagedHtml).not.toContain(`Preset ${QUOTE_PRESET_PAGE_SIZE + 1}`);
  });

  it('has complete VI/EN i18n coverage for QUOTE_PRICE_FROM including preset', () => {
    for (const locale of ['vi', 'en'] as const) {
      const suggest = (catalog(locale) as unknown as { quotes: { suggest: { priceFrom: Record<string, string> } } }).quotes.suggest;
      expect(Object.keys(suggest.priceFrom).sort()).toEqual([...QUOTE_PRICE_FROM].sort());
    }
    expect(viMessages.quotes.presets.dialogTitle).toBeTruthy();
    expect(enMessages.quotes.presets.dialogTitle).toBeTruthy();
    expect(viMessages.quotes.presets.prevPage).toBeTruthy();
    expect(enMessages.quotes.presets.prevPage).toBeTruthy();
    expect(viMessages.quotes.presets.nextPage).toBeTruthy();
    expect(enMessages.quotes.presets.nextPage).toBeTruthy();
  });

  it('exports QuotePresetsDialog component cleanly', () => {
    expect(typeof QuotePresetsDialog).toBe('function');
  });
});
