// SPDX-License-Identifier: AGPL-3.0-only
// The reconciliation panel on the Fixed assets screen (#6792), rendered on the server with the answer of finance.fixed_assets.opening_check seeded in the cache, in Vietnamese and English: per 214 account what the
// register carries against the opening entry, the difference, the assets registered against another opening date, a calm line when everything matches, and nothing at all without a brought-forward asset.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FixedAssetOpeningCheck } from '@ludy/kernel-contract';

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

const { OpeningCheck } = await import('../src/routes/fixed-assets.tsx');
const { catalog } = await import('../src/i18n/runtime.ts');

const ASSET = '0190a000-0000-7000-8000-0000000000a1';
const MATCHING: FixedAssetOpeningCheck = {
  openingDate: '2025-12-31',
  accounts: [{ account: '2141', registered: '48000000', opening: '48000000', difference: '0' }],
  differences: [],
  moved: [],
  open: 0,
};
const DIFFERENT: FixedAssetOpeningCheck = {
  openingDate: '2025-12-31',
  accounts: [
    { account: '2141', registered: '58000000', opening: '48000000', difference: '10000000' },
    { account: '2142', registered: '0', opening: '3000000', difference: '-3000000' },
  ],
  differences: [
    { code: 'fixed_asset.bf_214_mismatch', account: '2141', registered: '58000000', opening: '48000000', difference: '10000000' },
    { code: 'fixed_asset.bf_214_mismatch', account: '2142', registered: '0', opening: '3000000', difference: '-3000000' },
  ],
  moved: [],
  open: 2,
};
const MOVED: FixedAssetOpeningCheck = {
  openingDate: '2025-11-30',
  accounts: [{ account: '2141', registered: '48000000', opening: '48000000', difference: '0' }],
  differences: [],
  moved: [{ code: 'fixed_asset.bf_opening_moved', assetId: ASSET, name: 'Máy cắt CNC', scheduledFrom: '2026-01', openingFrom: '2025-12' }],
  open: 1,
};
const GONE: FixedAssetOpeningCheck = {
  openingDate: null,
  accounts: [{ account: '2141', registered: '48000000', opening: '0', difference: '48000000' }],
  differences: [],
  moved: [{ code: 'fixed_asset.bf_opening_moved', assetId: ASSET, name: 'Máy cắt CNC', scheduledFrom: '2026-01', openingFrom: null }],
  open: 1,
};

function render(check: FixedAssetOpeningCheck | null | undefined, locale: 'vi' | 'en'): string {
  cache.current.clear();
  if (check !== undefined) cache.current.setQueryData(['fixedAssets', 'openingCheck'], check, { updatedAt: 1000 });
  return renderToString(
    <QueryClientProvider client={cache.current}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        <OpeningCheck />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => cache.current?.clear());

describe('the brought-forward depreciation panel on the Fixed assets screen (#6792)', () => {
  it('shows nothing when the register has no brought-forward asset, or before the answer comes', () => {
    expect(render(null, 'en')).not.toContain('opening-check');
    expect(render(undefined, 'en')).not.toContain('opening-check');
  });

  it('says calmly that it matches, and still shows the account rows', () => {
    const html = render(MATCHING, 'en');
    expect(html).toContain('data-testid="opening-check-ok"');
    expect(html).toContain('data-open="false"');
    expect(html).toContain('The depreciation brought forward matches account 214 of the opening entry.');
    expect(html.match(/data-testid="opening-check-account"/g)).toHaveLength(1);
    expect(html).toContain('data-differs="false"');
    expect(html).not.toContain('opening-check-moved');
  });

  it('shows each account with what the register and the opening entry carry and the difference, including a negative one', () => {
    const en = render(DIFFERENT, 'en');
    expect(en).toContain('data-open="true"');
    expect(en).not.toContain('opening-check-ok');
    expect(en.match(/data-testid="opening-check-account"/g)).toHaveLength(2);
    expect(en.match(/data-differs="true"/g)).toHaveLength(2);
    expect(en).toContain('2141');
    expect(en).toContain('2142');
    expect(en).toMatch(/10[.,\s]000[.,\s]000/);
    expect(en.match(/>Differs</g)).toHaveLength(2);
    expect(en).toContain('In the register');
    expect(en).toContain('In the opening entry');
    const vi = render(DIFFERENT, 'vi');
    expect(vi).toContain('Trong sổ tài sản');
    expect(vi).toContain('Chênh lệch');
    // A reconciliation, never a refusal: the panel says so and has no button.
    expect(en).toContain('A difference blocks nothing');
    expect(en).not.toContain('<button');
  });

  it('lists the assets registered against another opening date, with the two months', () => {
    const en = render(MOVED, 'en');
    expect(en).toContain('Registered against another opening date');
    expect(en).toContain('Máy cắt CNC: its schedule posts from 01/2026, the opening entry in force starts the books in 12/2025');
    expect(render(MOVED, 'vi')).toContain('Máy cắt CNC: lịch khấu hao ghi từ 01/2026, bút toán số dư đầu kỳ đang hiệu lực bắt đầu sổ từ 12/2025');
  });

  it('says there is no opening entry in force when it was reversed, and lists the assets without a date to compare', () => {
    const en = render(GONE, 'en');
    expect(en).toContain('data-testid="opening-check-none"');
    expect(en).toContain('There is no opening entry in force');
    expect(en).toContain('Máy cắt CNC: its schedule posts from 01/2026, there is no opening entry in force');
    // No account rows are compared against nothing.
    expect(en).not.toContain('opening-check-account');
    expect(render(GONE, 'vi')).toContain('Hiện không có bút toán số dư đầu kỳ đang hiệu lực');
  });
});
