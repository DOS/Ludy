// SPDX-License-Identifier: AGPL-3.0-only
// Fixed assets disposal re-proposal UI (#6902): ended fixed asset rows show the "Prepare the disposal voucher" action when disposal === 'can_propose' (for roles that can enter),
// or a calm inline explanation for waiting / done / not_tracked, and EndPanel opens in disposal-only locked-month mode for an already-ended asset, in Vietnamese and English.
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FixedAsset } from '@ludy/kernel-contract';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')), retryOnMount: false });
        if (prop === 'mutationOptions') return (opts?: Record<string, unknown>) => ({ mutationFn: () => Promise.resolve(undefined), ...opts });
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: cache.current, errorMessage: String, apiFetch: () => Promise.reject(new Error('not used')), getCurrentOrg: () => null };
});
vi.mock('../src/components/entity-switcher.tsx', () => ({ useChosenEntity: () => ({ ready: true, legalEntityId: undefined }) }));
vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'demo' }),
  useLocation: () => ({ searchStr: '', hash: '', pathname: '/demo/fixed-assets' }),
  Link: ({ children, className }: { children: ReactNode; className?: string }) => <a className={className}>{children}</a>,
}));
vi.mock('../src/components/form-panel.tsx', () => ({
  FormPanel: ({ title, children, footer }: { title: string; children: ReactNode; footer: ReactNode | ((close: () => void) => ReactNode) }) => (
    <section data-testid="form-panel">
      <h2>{title}</h2>
      <form>{children}</form>
      <div>{typeof footer === 'function' ? footer(() => undefined) : footer}</div>
    </section>
  ),
  DuplicateHint: () => null,
}));

const { EndPanel, FixedAssetsPage } = await import('../src/routes/fixed-assets.tsx');
const { catalog } = await import('../src/i18n/runtime.ts');

const makeAsset = (over: Partial<FixedAsset> = {}): FixedAsset => ({
  id: '0190a000-0000-7000-8000-0000000000a1',
  kind: 'fixed_asset',
  name: 'Máy cắt CNC',
  cost: '36000000',
  assetAccount: '2111',
  accumulatedAccount: '2141',
  expenseAccount: '6422',
  startMonth: '2026-01',
  months: 36,
  broughtForward: null,
  lastMonth: '2028-12',
  ended: { month: '2026-09', reason: 'Hỏng không sửa được' },
  source: null,
  posted: '9000000',
  postedMonths: 9,
  remaining: '27000000',
  lastPostedMonth: '2026-09',
  disposal: 'can_propose',
  ...over,
});

function renderPage(assets: FixedAsset[], locale: 'vi' | 'en', role: 'member' | 'viewer' = 'member'): string {
  cache.current.clear();
  cache.current.setQueryData(['fixedAssets', 'list'], assets, { updatedAt: 1000 });
  cache.current.setQueryData(['fixedAssets', 'unregistered'], { lines: [], total: 0, covered: 0 }, { updatedAt: 1000 });
  cache.current.setQueryData(['fixedAssets', 'openingCheck'], null, { updatedAt: 1000 });
  cache.current.setQueryData(['org', 'get'], { role }, { updatedAt: 1000 });
  return renderToString(
    <QueryClientProvider client={cache.current}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        <FixedAssetsPage />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function renderEndPanel(asset: FixedAsset, locale: 'vi' | 'en'): string {
  cache.current.clear();
  return renderToString(
    <QueryClientProvider client={cache.current}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        <EndPanel asset={asset} slug="demo" onClose={() => undefined} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => cache.current?.clear());

describe('fixed assets row disposal action and status (#6902)', () => {
  it('shows the 44px prepare disposal voucher action for can_propose ended fixed assets for members, and hides it for viewers', () => {
    const asset = makeAsset({ disposal: 'can_propose' });
    const viHtml = renderPage([asset], 'vi', 'member');
    expect(viHtml).toContain('data-testid="repropose-disposal"');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toContain('Lập chứng từ thanh lý');
    expect(viHtml).not.toContain('data-testid="disposal-status"');

    const enHtml = renderPage([asset], 'en', 'member');
    expect(enHtml).toContain('data-testid="repropose-disposal"');
    expect(enHtml).toContain('Prepare the disposal voucher');

    const viewerHtml = renderPage([asset], 'vi', 'viewer');
    expect(viewerHtml).not.toContain('data-testid="repropose-disposal"');
  });

  it('explains calmly why the action is not offered for waiting, done, and not_tracked ended fixed assets', () => {
    for (const [state, viText, enText] of [
      ['waiting', 'Chứng từ thanh lý đang chờ duyệt ở màn Chứng từ chờ duyệt.', 'A disposal voucher proposal is waiting in the Inbox.'],
      ['done', 'Đã ghi sổ chứng từ thanh lý.', 'The disposal voucher has been posted.'],
      ['not_tracked', 'Tài sản dừng trước khi sổ theo dõi đề xuất thanh lý nên không lập lại chứng từ tại đây.', 'Stopped before disposal proposals were tracked, so a voucher cannot be prepared again here.'],
    ] as const) {
      const asset = makeAsset({ disposal: state });
      const viHtml = renderPage([asset], 'vi');
      expect(viHtml).not.toContain('data-testid="repropose-disposal"');
      expect(viHtml).toContain(`data-disposal="${state}"`);
      expect(viHtml).toContain(viText);

      const enHtml = renderPage([asset], 'en');
      expect(enHtml).not.toContain('data-testid="repropose-disposal"');
      expect(enHtml).toContain(`data-disposal="${state}"`);
      expect(enHtml).toContain(enText);
    }
  });

  it('shows neither the disposal button nor a disposal status for open assets or ended prepaid costs', () => {
    const openAsset = makeAsset({ id: '0190a000-0000-7000-8000-0000000000a2', ended: null, disposal: 'none' });
    const endedPrepaid = makeAsset({
      id: '0190a000-0000-7000-8000-0000000000a3',
      kind: 'prepaid_cost',
      assetAccount: '242',
      accumulatedAccount: null,
      disposal: 'none',
    });
    const html = renderPage([openAsset, endedPrepaid], 'vi');
    expect(html).not.toContain('data-testid="repropose-disposal"');
    expect(html).not.toContain('data-testid="disposal-status"');
  });
});

describe('EndPanel in disposal re-proposal mode (#6902)', () => {
  it('locks the month to the ended month, shows only disposal choices, and omits the reason input in vi and en', () => {
    const ended = makeAsset({ disposal: 'can_propose', ended: { month: '2026-09', reason: 'Hỏng không sửa được' } });

    const viHtml = renderEndPanel(ended, 'vi');
    expect(viHtml).toContain('Lập chứng từ thanh lý Máy cắt CNC');
    expect(viHtml).toContain('Thanh lý, nhượng bán');
    expect(viHtml).toContain('Xóa sổ (mất, hỏng)');
    expect(viHtml).not.toContain('Lý do khác (chỉ dừng khấu hao)');
    expect(viHtml).toContain('value="09/2026"');
    expect(viHtml).toMatch(/readonly=""/i);
    expect(viHtml).toContain('Tháng dừng đã khóa theo lần dừng trước');
    expect(viHtml).not.toContain('Ví dụ: Thanh lý, nhượng bán');

    const enHtml = renderEndPanel(ended, 'en');
    expect(enHtml).toContain('Prepare the disposal voucher for Máy cắt CNC');
    expect(enHtml).toContain('Disposal or sale');
    expect(enHtml).toContain('Written off (lost, broken)');
    expect(enHtml).not.toContain('Another reason (stop depreciation only)');
    expect(enHtml).toContain('value="09/2026"');
    expect(enHtml).toMatch(/readonly=""/i);
    expect(enHtml).toContain('Fixed to the stop month');
    expect(enHtml).not.toContain('For example: disposed of, sold');
  });

  it('keeps the full stop-depreciation form when the asset has not ended', () => {
    const open = makeAsset({ ended: null, disposal: 'none' });
    const enHtml = renderEndPanel(open, 'en');
    expect(enHtml).toContain('Stop depreciating Máy cắt CNC');
    expect(enHtml).toContain('Another reason (stop depreciation only)');
    expect(enHtml).toContain('For example: disposed of, sold');
    expect(enHtml).not.toContain('Fixed to the stop month');
  });
});
