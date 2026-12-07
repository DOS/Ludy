// SPDX-License-Identifier: AGPL-3.0-only
// Stock costing method settings card UI tests (#7039, Refs #2525, #2499; Build 14a):
// method selector, locked badge, household Circular 152 notice, read-only member view, and i18n parity.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StockCostingView } from '@ludy/kernel-contract';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')), retryOnMount: false });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), client: node([]), queryClient: cache.current, errorMessage: (e: unknown) => String(e) };
});

const { StockCostingCard } = await import('../src/components/stock-costing.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { en } = await import('../src/i18n/messages/en.ts');
const { vi: viMessages } = await import('../src/i18n/messages/vi.ts');

const BASE_VIEW: StockCostingView = {
  legalEntityId: '00000000-0000-4000-8000-0000000000e1',
  fiscalYear: 2026,
  method: 'monthly_weighted_average',
  locked: false,
  closedMonthsCount: 0,
  firstClosedMonth: null,
  isHousehold: false,
};

function renderCard(locale: 'vi' | 'en', view: StockCostingView, canManage = true): string {
  setActiveLocale(locale);
  cache.current.setQueryData(['stock', 'costing', 'get'], view);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>
        <StockCostingCard legalEntityId={view.legalEntityId} ready canManage={canManage} />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

describe('StockCostingCard (#7039)', () => {
  beforeEach(() => cache.current.clear());

  it('renders method selector and Ly explanation button for owners/admins when unlocked', () => {
    const html = renderCard('vi', BASE_VIEW, true);
    expect(html).toContain('stock-costing-card');
    expect(html).toContain('stock-costing-method');
    expect(html).toContain('stock-costing-save');
    expect(html).toContain('stock-costing-explain-btn');
    expect(html).not.toContain('stock-costing-locked');
    expect(html).not.toContain('stock-costing-household-notice');
  });

  it('renders locked badge and hides save button when a month in the fiscal year is closed', () => {
    const html = renderCard('vi', { ...BASE_VIEW, method: 'fifo', locked: true, closedMonthsCount: 1, firstClosedMonth: '2026-01' }, true);
    expect(html).toContain('stock-costing-locked');
    expect(html).toContain('2026-01');
    expect(html).not.toContain('stock-costing-save');
  });

  it('renders read-only method label for non-manager roles', () => {
    const html = renderCard('en', { ...BASE_VIEW, method: 'moving_average' }, false);
    expect(html).toContain('stock-costing-method-readonly');
    expect(html).toContain('Moving weighted average');
    expect(html).not.toContain('stock-costing-save');
  });

  it('renders Circular 152 notice when a household entity uses moving_average or fifo', () => {
    const htmlFifo = renderCard('vi', { ...BASE_VIEW, isHousehold: true, method: 'fifo' }, true);
    expect(htmlFifo).toContain('stock-costing-household-notice');
    expect(htmlFifo).toContain('152');

    cache.current.clear();
    const htmlDefault = renderCard('vi', { ...BASE_VIEW, isHousehold: true, method: 'monthly_weighted_average' }, true);
    expect(htmlDefault).not.toContain('stock-costing-household-notice');
  });

  it('defines vi/en command labels, error messages, and AI feature labels', () => {
    expect(en.commands.finance.stock_costing.get.trim()).not.toBe('');
    expect(en.commands.finance.stock_costing.set.trim()).not.toBe('');
    expect(viMessages.commands.finance.stock_costing.get.trim()).not.toBe('');
    expect(viMessages.commands.finance.stock_costing.set.trim()).not.toBe('');
    expect(en.kernelErrors.codes.STOCK_COSTING_YEAR_LOCKED.trim()).not.toBe('');
    expect(viMessages.kernelErrors.codes.STOCK_COSTING_YEAR_LOCKED.trim()).not.toBe('');
    expect(en.aiMeter.features.finance_stock_costing_explain.trim()).not.toBe('');
    expect(viMessages.aiMeter.features.finance_stock_costing_explain.trim()).not.toBe('');
  });
});
