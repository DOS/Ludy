// SPDX-License-Identifier: AGPL-3.0-only
// The suppliers' delivery days on the stock screen (#7283): the bound of the field, the line with the saved number (14 until set), the control only for owners and admins, and the labels in both languages.
import { QueryClientProvider } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return (options: object) => ({ mutationFn: () => Promise.resolve({ leadDays: 7 }), ...options });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: cache.current, errorMessage: (e: unknown) => String(e) };
});

const { StockLeadTime, parseLeadDays } = await import('../src/components/stock-lead-time.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

function render(saved: { leadDays: number } | null, locale: 'vi' | 'en' = 'en'): string {
  setActiveLocale(locale);
  if (saved) cache.current.setQueryData(['stock', 'settings', 'get'], saved);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>
        <StockLeadTime ready />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

describe('suppliers delivery days (#7283)', () => {
  beforeEach(() => cache.current.clear());

  it('accepts whole days from 1 to 90 and nothing else', () => {
    expect(parseLeadDays('1')).toBe(1);
    expect(parseLeadDays(' 14 ')).toBe(14);
    expect(parseLeadDays('90')).toBe(90);
    for (const bad of ['', '0', '91', '100', '-3', '7.5', '7,5', '1e1', 'abc', '0007x']) expect(parseLeadDays(bad), bad).toBeNull();
  });

  it('shows the saved number with a change button, 14 until an owner sets another', () => {
    const set = render({ leadDays: 7 });
    expect(set).toContain('Suppliers deliver in 7 days');
    expect(set).toContain('data-testid="stock-lead-time-change"');
    expect(set).not.toContain('stock-lead-time-input');
    cache.current.clear();
    expect(render(null)).toContain('Suppliers deliver in 14 days');
  });

  it('speaks Vietnamese', () => {
    const html = render({ leadDays: 7 }, 'vi');
    expect(html).toContain('Nhà cung cấp giao hàng trong 7 ngày');
    expect(html).toContain('Đổi');
  });

  it('is on the stock screen for owners and admins only, above the running-low list', () => {
    const source = readFileSync(new URL('../src/routes/stock.tsx', import.meta.url), 'utf8');
    expect(source).toMatch(/\{canRecordOpening && <StockLeadTime ready=\{entity\.ready\} \/>\}\s*<LowStock /);
    expect(source).toMatch(/const canRecordOpening = org\.data\?\.role === 'owner' \|\| org\.data\?\.role === 'admin';/);
  });

  it('has the labels in both languages', () => {
    for (const key of ['label', 'value', 'change', 'save', 'invalid'] as const) {
      expect(viMessages.stock.leadTime[key], key).toBeTruthy();
      expect(en.stock.leadTime[key], key).toBeTruthy();
    }
  });
});
