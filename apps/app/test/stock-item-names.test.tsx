// SPDX-License-Identifier: AGPL-3.0-only
// The names taught to a stock item (#7467): the list with its source and factor, forget only for people who can write, a failed read that offers a retry, and the panel on the item row.
import { QueryClientProvider } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StockItem } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, retryOnMount: false, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return (options: object) => ({ mutationFn: () => Promise.resolve({ removed: true }), ...options });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), client: node([]), queryClient: cache.current, errorMessage: (e: unknown) => String(e) };
});

const { StockItemNames } = await import('../src/components/stock-item-names.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const ITEM = { id: 'item-1', legalEntityId: 'le-1', code: 'SP001', name: 'Gạo thơm', unit: 'kg', kind: 'goods', stockAccount: '156', trade: 'goods', active: true, trackLots: false, onHand: '0', moves: 0 } as StockItem;
const KEY = ['stock', 'aliases', 'list'];

const names = [
  { id: 'a2', itemId: 'item-1', source: 'text', key: 'thùng gạo', factor: '12', unit: 'thùng', createdAt: '2026-11-02T01:00:00.000Z' },
  { id: 'a1', itemId: 'item-1', source: 'sku-77', key: 'gao-5kg', factor: '1', unit: null, createdAt: '2026-11-01T01:00:00.000Z' },
];

function render(canWrite: boolean, locale: 'vi' | 'en' = 'en'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>
        <StockItemNames item={ITEM} canWrite={canWrite} onClose={() => undefined} />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

describe('the names taught to a stock item (#7467)', () => {
  beforeEach(() => cache.current.clear());

  it('lists each name with its factor, unit, source and date, and a forget button for a writer', () => {
    cache.current.setQueryData(KEY, names);
    const html = render(true);
    expect(html).toContain('Known names of Gạo thơm');
    expect(html.match(/data-testid="stock-name"/g)).toHaveLength(2);
    expect(html).toContain('thùng gạo');
    expect(html).toContain('Invoice line');
    // A source that is no known platform shows as it is; a name taught with no unit says any unit.
    expect(html).toContain('sku-77');
    expect(html).toContain('Any unit');
    expect(html.match(/data-testid="stock-name-forget"/g)).toHaveLength(2);
    expect(html).toContain('aria-label="Forget this name: thùng gạo"');
  });

  it('shows a viewer the names and no forget button', () => {
    cache.current.setQueryData(KEY, names);
    const html = render(false);
    expect(html).toContain('thùng gạo');
    expect(html).not.toContain('stock-name-forget');
  });

  it('says what fills an empty list', () => {
    cache.current.setQueryData(KEY, []);
    const html = render(true);
    expect(html).toContain('data-testid="stock-names-empty"');
    expect(html).toContain('No name is remembered for this item yet');
  });

  it('offers a retry when the read fails, not an empty list', () => {
    const query = cache.current.getQueryCache().build(cache.current, { queryKey: KEY });
    query.setState({ ...query.state, status: 'error', fetchStatus: 'idle', error: new Error('network down'), data: undefined, errorUpdateCount: 1 } as never);
    const html = render(true);
    expect(html).not.toContain('stock-names-empty');
    expect(html).toContain('role="alert"');
    expect(html).toContain('network down');
  });

  it('speaks Vietnamese', () => {
    cache.current.setQueryData(KEY, names);
    const html = render(true, 'vi');
    expect(html).toContain('Tên đã nhớ của Gạo thơm');
    expect(html).toContain('Dòng hóa đơn');
    expect(html).toContain('Quên tên này');
  });

  it('has every label in both languages and is on the item row', () => {
    for (const key of ['names', 'namesTitle', 'namesHint', 'namesEmpty', 'nameKey', 'nameFactor', 'nameUnit', 'nameSource', 'nameTaught', 'nameAnyUnit', 'nameForget', 'nameForgetLabel', 'nameForgetConfirm', 'nameForgetAsk'] as const) {
      expect(viMessages.stock[key], key).toBeTruthy();
      expect(en.stock[key], key).toBeTruthy();
    }
    for (const key of ['text', 'shopee', 'tiktok_shop', 'lazada'] as const) {
      expect(viMessages.stock.nameSources[key], key).toBeTruthy();
      expect(en.stock.nameSources[key], key).toBeTruthy();
    }
    const source = readFileSync(new URL('../src/routes/stock.tsx', import.meta.url), 'utf8');
    expect(source).toMatch(/data-testid="stock-item-names"/);
    expect(source).toMatch(/<StockItemNames key=\{viewingNames\.id\}/);
  });
});
