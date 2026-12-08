// SPDX-License-Identifier: AGPL-3.0-only
// Written-rule gaps on the fixed-assets, sales-invoice, household and marketplace screens (#7468): a failed read says so and offers a retry instead of showing nothing (DESIGN.md 5.3), and a
// checkbox is the shared one with a 44 px target on a phone (DESIGN.md 4.2, 7).
import { QueryClientProvider } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import type { ReactElement } from 'react';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')), retryOnMount: false });
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: cache.current, errorMessage: String, apiFetch: () => Promise.reject(new Error('not used')), getCurrentOrg: () => null };
});
vi.mock('../src/components/entity-switcher.tsx', () => ({ useChosenEntity: () => ({ ready: true, legalEntityId: undefined }) }));

const { OpeningCheck, UnregisteredLines } = await import('../src/routes/fixed-assets.tsx');
const { catalog } = await import('../src/i18n/runtime.ts');

function fail(key: string[]): void {
  const query = cache.current.getQueryCache().build(cache.current, { queryKey: key });
  query.setState({ ...query.state, status: 'error', fetchStatus: 'idle', error: new Error('network down'), data: undefined, errorUpdateCount: 1 } as never);
}

function render(node: ReactElement): string {
  return renderToString(
    <QueryClientProvider client={cache.current}>
      <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

beforeEach(() => cache.current?.clear());

describe('fixed assets: a failed read offers a retry (#7468, DESIGN.md 5.3)', () => {
  it('the opening check says it could not load, not nothing', () => {
    fail(['fixedAssets', 'openingCheck']);
    const html = render(<OpeningCheck />);
    expect(html).toContain('data-testid="load-error"');
    expect(html).toContain('network down');
    expect(html).toContain('data-testid="load-error-retry"');
  });

  it('the purchase lines not yet in the register say it could not load, not that there are none', () => {
    fail(['fixedAssets', 'unregistered']);
    const html = render(<UnregisteredLines canEnter onEnter={() => undefined} />);
    expect(html).toContain('data-testid="load-error"');
    expect(html).toContain('data-testid="load-error-retry"');
    expect(html).not.toContain('unregistered-assets');
  });

  it('the register list itself uses LoadError, not a bare line of text', () => {
    const text = source('../src/routes/fixed-assets.tsx');
    expect(text).toMatch(/assets\.error \? \(\s*<LoadError error=\{assets\.error\} refetch=\{assets\.refetch\}/);
    expect(text).not.toMatch(/<ErrorText>\{errorMessage\(assets\.error\)\}/);
  });
});

describe('marketplace orders: a failed list read offers a retry (#7468)', () => {
  it('the order list and the unassigned lines use LoadError, not a bare line of text', () => {
    const text = source('../src/components/marketplace-orders.tsx');
    expect(text).toMatch(/orders\.error \? \(\s*<LoadError error=\{orders\.error\} refetch=\{orders\.refetch\}/);
    expect(text).toContain('<LoadError error={unassigned.error} refetch={unassigned.refetch}');
    expect(text).not.toMatch(/<ErrorText>\{errorMessage\((orders|unassigned)\.error\)\}/);
  });
});

describe('the shared Checkbox on the money screens (#7468, DESIGN.md 4.2, 7)', () => {
  it.each(['../src/routes/sales-invoices.tsx', '../src/routes/household.tsx', '../src/components/marketplace-orders.tsx'])('%s has no raw checkbox input', (path) => {
    const text = source(path);
    expect(text).not.toMatch(/type=["']checkbox["']/);
    expect(text).toContain("from '@ludy/ui/components/checkbox'");
    // Every labelled checkbox row is a 44 px target on a phone.
    for (const row of text.match(/<label[^>]*>\s*<Checkbox/g) ?? []) expect(row, row).toContain('min-h-11');
  });
});
